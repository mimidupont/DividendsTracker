-- 017_flows_and_corrections.sql — idempotent; adds a column, replaces record_event().
alter table transactions add column if not exists flow_czk numeric;

-- A regular and a special dividend can be paid on the same day.
alter table dividends_received drop constraint if exists dividends_received_profile_id_symbol_payment_date_key;
create unique index if not exists dividends_received_payment_uniq
  on dividends_received (profile_id, symbol, payment_date, gross_amount);

create or replace function record_event(p_profile_id uuid, p_event jsonb)
returns jsonb
language plpgsql
as $$
declare
  v_kind     text    := p_event->>'kind';
  v_class    text    := coalesce(p_event->>'asset_class', 'none');
  v_date     date    := (p_event->>'date')::date;
  v_ccy      text    := upper(coalesce(p_event->>'currency', 'CZK'));
  v_fx       numeric := (p_event->>'fx_rate_czk')::numeric;
  v_fee      numeric := coalesce((p_event->>'fee')::numeric, 0);
  v_tax      numeric := coalesce((p_event->>'tax')::numeric, 0);
  v_notes    text    := nullif(p_event->>'notes', '');
  v_qty      numeric := (p_event->>'quantity')::numeric;
  v_price    numeric := (p_event->>'price')::numeric;
  v_symbol   text    := nullif(upper(trim(coalesce(p_event->>'symbol', ''))), '');
  v_cash_acc uuid    := nullif(p_event->>'cash_account_id', '')::uuid;
  v_asset_id uuid;
  v_amount   numeric;          -- signed ledger amount in v_ccy
  v_cash_delta numeric := 0;   -- change to the settling bank account
  v_external boolean := false;
  v_txn_type text;
  v_holding  holdings;
  v_crypto   crypto_holdings;
  v_bond     bond_holdings;
  v_acc      bank_accounts;
  v_lot_price numeric;
  v_old_cost numeric;
  v_new_cost numeric;
  v_gross    numeric;
  v_drip_shares numeric;
  v_drip_price  numeric;
  v_txn_id   uuid;
  v_accrued  numeric;
  v_old_bond_cost numeric;
  v_new_bond_cost numeric;
  v_flow     numeric := 0;     -- net money in (+) / out (-) of tracked wealth, in v_ccy
  v_self     boolean := coalesce((p_event->>'balance_by_hand')::boolean, false);
  v_reinvested boolean := false;
  v_drip_fx  numeric;
begin
  if p_profile_id is null then raise exception 'profile is required'; end if;
  if v_date is null then raise exception 'date is required'; end if;
  if v_fx is null or v_fx <= 0 then raise exception 'fx_rate_czk must be positive'; end if;
  if v_ccy = 'CZK' and v_fx <> 1 then raise exception 'fx_rate_czk must be 1 for CZK'; end if;
  if v_fee < 0 or v_tax < 0 then raise exception 'fee and tax cannot be negative'; end if;

  -- ── Stocks & ETFs ──────────────────────────────────────────────────────────
  if v_class = 'stock' and v_kind in ('buy', 'sell') then
    if v_symbol is null then raise exception 'symbol is required'; end if;
    if v_qty is null or v_qty <= 0 or v_price is null or v_price <= 0 then
      raise exception 'quantity and price must be positive';
    end if;

    select * into v_holding from holdings
    where profile_id = p_profile_id and upper(symbol) = v_symbol
    for update;

    if v_kind = 'buy' then
      if not found then
        insert into holdings (profile_id, symbol, name, shares, avg_price, currency, exchange,
                              purchase_date, is_dividend_payer, avg_fx_czk)
        values (p_profile_id, v_symbol, coalesce(nullif(p_event->>'name', ''), v_symbol), 0, v_price,
                v_ccy, nullif(p_event->>'exchange', ''), v_date,
                coalesce((p_event->>'is_dividend_payer')::boolean, true), v_fx)
        returning * into v_holding;
      elsif upper(v_holding.currency) <> v_ccy then
        raise exception 'this position is booked in %, not %', v_holding.currency, v_ccy;
      end if;

      -- Fees are part of the acquisition cost (Czech convention).
      v_lot_price := v_price + v_fee / v_qty;
      v_old_cost  := v_holding.shares * v_holding.avg_price;
      v_new_cost  := v_qty * v_lot_price;

      update holdings set
        shares     = v_holding.shares + v_qty,
        avg_price  = (v_old_cost + v_new_cost) / (v_holding.shares + v_qty),
        avg_fx_czk = case
          when v_holding.shares <= 0 then v_fx
          when v_holding.avg_fx_czk is null then null
          else (v_old_cost * v_holding.avg_fx_czk + v_new_cost * v_fx) / (v_old_cost + v_new_cost)
        end,
        purchase_date = coalesce(v_holding.purchase_date, v_date),
        updated_at = now()
      where id = v_holding.id
      returning * into v_holding;

      insert into holding_lots (profile_id, holding_id, symbol, shares, purchase_price, purchase_date, notes, fx_rate_czk)
      values (p_profile_id, v_holding.id, v_holding.symbol, v_qty, v_lot_price, v_date, v_notes, v_fx);

      v_amount := -(v_qty * v_price);
      v_cash_delta := v_amount - v_fee;
    else
      if not found then raise exception 'no % position to sell', v_symbol; end if;
      if v_qty > v_holding.shares + 1e-9 then
        raise exception 'cannot sell % — only % held', v_qty, v_holding.shares;
      end if;
      if upper(v_holding.currency) <> v_ccy then
        raise exception 'this position is booked in %, not %', v_holding.currency, v_ccy;
      end if;
      -- Average cost and its FX rate are unchanged by a sale; the position is
      -- kept at zero shares so its lots and history stay attached.
      update holdings set
        shares = greatest(0, v_holding.shares - v_qty),
        updated_at = now()
      where id = v_holding.id;
      v_amount := v_qty * v_price;
      v_cash_delta := v_amount - v_fee - v_tax;
    end if;
    v_asset_id := v_holding.id;
    v_txn_type := v_kind;

  -- ── Stock split: shares × ratio, prices ÷ ratio, value unchanged ──────────
  elsif v_class = 'stock' and v_kind = 'split' then
    if v_symbol is null then raise exception 'symbol is required'; end if;
    if v_qty is null or v_qty <= 0 then raise exception 'split ratio must be positive'; end if;
    select * into v_holding from holdings
    where profile_id = p_profile_id and upper(symbol) = v_symbol
    for update;
    if not found then raise exception 'no % position to split', v_symbol; end if;
    update holdings set shares = shares * v_qty, avg_price = avg_price / v_qty,
      manual_price = manual_price / v_qty, updated_at = now()
    where id = v_holding.id;
    update holding_lots set shares = shares * v_qty, purchase_price = purchase_price / v_qty
    where holding_id = v_holding.id and profile_id = p_profile_id;
    v_asset_id := v_holding.id;
    v_amount := 0;
    v_ccy := upper(v_holding.currency);
    v_fx := coalesce(v_holding.avg_fx_czk, 1);
    v_txn_type := 'split';

  -- ── Crypto (priced in USD) ─────────────────────────────────────────────────
  elsif v_class = 'crypto' and v_kind in ('buy', 'sell') then
    if v_ccy <> 'USD' then raise exception 'crypto trades are recorded in USD'; end if;
    if v_qty is null or v_qty <= 0 or v_price is null or v_price <= 0 then
      raise exception 'quantity and price must be positive';
    end if;
    -- One coin can sit in several wallets (one row each). The row the user
    -- acted on is named by crypto_id; picking "the oldest row for this coin"
    -- sold from the wrong wallet, or failed when that row was already empty.
    if nullif(p_event->>'crypto_id', '') is not null then
      select * into v_crypto from crypto_holdings
      where id = (p_event->>'crypto_id')::uuid and profile_id = p_profile_id
      for update;
      if not found then raise exception 'crypto holding not found for this profile'; end if;
      if v_crypto.coin_id <> p_event->>'coin_id' then
        raise exception 'that holding is %, not %', v_crypto.coin_id, p_event->>'coin_id';
      end if;
    else
      -- No row named: prefer one that still holds some, oldest first.
      select * into v_crypto from crypto_holdings
      where profile_id = p_profile_id and coin_id = p_event->>'coin_id'
      order by (amount > 0) desc, created_at limit 1
      for update;
    end if;

    if v_kind = 'buy' then
      if not found then
        insert into crypto_holdings (profile_id, coin_id, symbol, name, amount, avg_cost_usd, purchase_date, avg_fx_czk)
        values (p_profile_id, p_event->>'coin_id', coalesce(v_symbol, upper(p_event->>'coin_id')),
                coalesce(nullif(p_event->>'name', ''), p_event->>'coin_id'), 0, v_price, v_date, v_fx)
        returning * into v_crypto;
      end if;
      v_lot_price := v_price + v_fee / v_qty;
      v_old_cost  := v_crypto.amount * v_crypto.avg_cost_usd;
      v_new_cost  := v_qty * v_lot_price;
      update crypto_holdings set
        amount       = v_crypto.amount + v_qty,
        avg_cost_usd = (v_old_cost + v_new_cost) / (v_crypto.amount + v_qty),
        avg_fx_czk   = case
          when v_crypto.amount <= 0 then v_fx
          when v_crypto.avg_fx_czk is null then null
          else (v_old_cost * v_crypto.avg_fx_czk + v_new_cost * v_fx) / (v_old_cost + v_new_cost)
        end,
        updated_at = now()
      where id = v_crypto.id;
      v_amount := -(v_qty * v_price);
      v_cash_delta := v_amount - v_fee;
    else
      if not found then raise exception 'no % holding to sell', p_event->>'coin_id'; end if;
      if v_qty > v_crypto.amount + 1e-12 then
        raise exception 'cannot sell % — only % held', v_qty, v_crypto.amount;
      end if;
      update crypto_holdings set amount = greatest(0, v_crypto.amount - v_qty), updated_at = now()
      where id = v_crypto.id;
      v_amount := v_qty * v_price;
      v_cash_delta := v_amount - v_fee - v_tax;
    end if;
    v_asset_id := v_crypto.id;
    v_symbol   := v_crypto.coin_id;
    v_txn_type := v_kind;

  -- ── Bonds ──────────────────────────────────────────────────────────────────
  elsif v_class = 'bond' and v_kind in ('buy', 'sell', 'coupon') then
    select * into v_bond from bond_holdings
    where id = (p_event->>'bond_id')::uuid and profile_id = p_profile_id
    for update;
    if not found then raise exception 'bond not found for this profile'; end if;
    if upper(v_bond.currency) <> v_ccy then
      raise exception 'this bond is denominated in %, not %', v_bond.currency, v_ccy;
    end if;
    v_symbol := v_bond.isin;
    v_asset_id := v_bond.id;

    if v_kind = 'coupon' then
      v_gross := (p_event->>'gross')::numeric;
      if v_gross is null or v_gross <= 0 then raise exception 'gross coupon must be positive'; end if;
      v_amount := v_gross;
      v_cash_delta := v_gross - v_tax;
      v_txn_type := 'interest';
      -- A reinvesting savings bond pays its coupon in new bonds.
      if v_bond.coupon_type = 'reinvest' then
        v_drip_shares := (v_gross - v_tax) / v_bond.face_value;
        v_old_bond_cost := v_bond.quantity * v_bond.face_value * coalesce(v_bond.purchase_clean_price_pct, 100) / 100
                           + coalesce(v_bond.purchase_accrued, 0);
        v_new_bond_cost := v_gross - v_tax;
        update bond_holdings set
          quantity = v_bond.quantity + v_drip_shares,
          -- The new bonds are bought at par.
          purchase_clean_price_pct = case when v_bond.purchase_clean_price_pct is null then null
            else (v_bond.quantity * v_bond.purchase_clean_price_pct + v_drip_shares * 100) / (v_bond.quantity + v_drip_shares) end,
          purchase_fx_czk = case when v_bond.purchase_fx_czk is null then null
            else (v_old_bond_cost * v_bond.purchase_fx_czk + v_new_bond_cost * v_fx) / (v_old_bond_cost + v_new_bond_cost) end,
          updated_at = now()
        where id = v_bond.id;
        -- Like DRIP: its own ledger buy, so a later redemption finds the cost.
        if v_drip_shares > 0 then
          insert into transactions (profile_id, txn_date, type, asset_class, symbol, asset_id, quantity, price,
            amount, fee, tax, currency, fx_rate_czk, is_external, notes, flow_czk)
          values (p_profile_id, v_date, 'buy', 'bond', v_symbol, v_bond.id, v_drip_shares, 100,
            -v_new_bond_cost, 0, 0, v_ccy, v_fx, false, 'Coupon reinvestment', 0);
        end if;
        v_reinvested := true;
        v_cash_delta := 0;
      end if;
    else
      v_price := (p_event->>'price_pct')::numeric;
      if v_qty is null or v_qty <= 0 or v_price is null or v_price <= 0 then
        raise exception 'quantity and price must be positive';
      end if;
      -- Clean price × par, plus accrued interest (AÚV) paid or received.
      v_accrued := coalesce((p_event->>'accrued')::numeric, 0);
      v_amount := v_qty * v_bond.face_value * v_price / 100 + v_accrued;
      if v_kind = 'buy' then
        -- Cost of what is already held and of this purchase, accrued included,
        -- so the blended purchase rate is weighted by money, not bond count.
        v_old_bond_cost := v_bond.quantity * v_bond.face_value * coalesce(v_bond.purchase_clean_price_pct, 100) / 100
                           + coalesce(v_bond.purchase_accrued, 0);
        v_new_bond_cost := v_amount;
        update bond_holdings set
          purchase_clean_price_pct = case when v_bond.quantity <= 0 or v_bond.purchase_clean_price_pct is null
            then v_price
            else (v_bond.quantity * v_bond.purchase_clean_price_pct + v_qty * v_price) / (v_bond.quantity + v_qty) end,
          purchase_fx_czk = case when v_bond.quantity <= 0 then v_fx
            when v_bond.purchase_fx_czk is null then null
            when v_old_bond_cost + v_new_bond_cost <= 0 then v_bond.purchase_fx_czk
            else (v_old_bond_cost * v_bond.purchase_fx_czk + v_new_bond_cost * v_fx) / (v_old_bond_cost + v_new_bond_cost) end,
          -- Accrued interest paid is part of the cost of the bonds held.
          purchase_accrued = case when v_bond.quantity <= 0 then v_accrued
            else coalesce(v_bond.purchase_accrued, 0) + v_accrued end,
          quantity = v_bond.quantity + v_qty,
          purchase_date = coalesce(v_bond.purchase_date, v_date),
          updated_at = now()
        where id = v_bond.id;
        v_amount := -v_amount;
        v_cash_delta := v_amount - v_fee;
      else
        if v_qty > v_bond.quantity + 1e-9 then
          raise exception 'cannot sell % — only % held', v_qty, v_bond.quantity;
        end if;
        update bond_holdings set
          quantity = greatest(0, v_bond.quantity - v_qty),
          -- The accrued interest paid goes out with the bonds sold, pro rata.
          purchase_accrued = case when v_bond.quantity - v_qty <= 1e-9 then 0
            else coalesce(v_bond.purchase_accrued, 0) * (v_bond.quantity - v_qty) / v_bond.quantity end,
          updated_at = now()
        where id = v_bond.id;
        v_cash_delta := v_amount - v_fee - v_tax;
      end if;
      v_txn_type := v_kind;
    end if;

  -- ── Dividends (optionally reinvested) ──────────────────────────────────────
  elsif v_kind = 'dividend' then
    if v_symbol is null then raise exception 'symbol is required'; end if;
    v_gross := (p_event->>'gross')::numeric;
    if v_gross is null or v_gross <= 0 then raise exception 'gross dividend must be positive'; end if;

    select * into v_holding from holdings
    where profile_id = p_profile_id and upper(symbol) = v_symbol
    for update;

    insert into dividends_received (profile_id, symbol, payment_date, ex_date, amount_per_share,
      shares_held, gross_amount, withholding_tax, currency, drip_shares_added, drip_price, notes, fx_rate_czk)
    values (p_profile_id, v_symbol, v_date, nullif(p_event->>'ex_date', '')::date,
      coalesce((p_event->>'amount_per_share')::numeric, 0),
      coalesce((p_event->>'shares_held')::numeric, v_holding.shares, 0),
      v_gross, v_tax, v_ccy,
      nullif((p_event->>'drip_shares')::numeric, 0), (p_event->>'drip_price')::numeric, v_notes, v_fx);

    v_amount := v_gross;
    v_cash_delta := v_gross - v_tax;
    v_txn_type := 'dividend';
    v_class := 'stock';
    v_asset_id := v_holding.id;

    v_drip_shares := (p_event->>'drip_shares')::numeric;
    v_drip_price  := (p_event->>'drip_price')::numeric;
    if v_drip_shares is not null and v_drip_shares > 0 then
      if v_holding.id is null then raise exception 'no % position to reinvest into', v_symbol; end if;
      if v_drip_price is null or v_drip_price <= 0 then raise exception 'drip_price must be positive'; end if;
      v_drip_fx := coalesce((p_event->>'drip_fx_rate_czk')::numeric, case when upper(v_holding.currency) = v_ccy then v_fx end);
      if v_drip_fx is null then raise exception 'drip_fx_rate_czk is required when the dividend and the position differ in currency'; end if;
      -- drip_price is in the holding's currency; the lot carries its own rate.
      v_old_cost := v_holding.shares * v_holding.avg_price;
      v_new_cost := v_drip_shares * v_drip_price;
      update holdings set
        shares = v_holding.shares + v_drip_shares,
        avg_price = (v_old_cost + v_new_cost) / (v_holding.shares + v_drip_shares),
        avg_fx_czk = case
          when v_holding.avg_fx_czk is null or (p_event->>'drip_fx_rate_czk') is null then v_holding.avg_fx_czk
          else (v_old_cost * v_holding.avg_fx_czk + v_new_cost * (p_event->>'drip_fx_rate_czk')::numeric)
               / (v_old_cost + v_new_cost)
        end,
        updated_at = now()
      where id = v_holding.id;
      insert into holding_lots (profile_id, holding_id, symbol, shares, purchase_price, purchase_date, notes, fx_rate_czk)
      values (p_profile_id, v_holding.id, v_holding.symbol, v_drip_shares, v_drip_price, v_date, 'DRIP',
              (p_event->>'drip_fx_rate_czk')::numeric);
      -- The reinvestment is a purchase in its own right: it gets its own
      -- ledger row so realized P&L and the time test know when these shares
      -- were acquired.
      insert into transactions (profile_id, txn_date, type, asset_class, symbol, asset_id, quantity, price,
        amount, fee, tax, currency, fx_rate_czk, is_external, notes, flow_czk)
      values (p_profile_id, v_date, 'buy', 'stock', v_holding.symbol, v_holding.id, v_drip_shares, v_drip_price,
        -(v_drip_shares * v_drip_price), 0, 0, upper(v_holding.currency),
        v_drip_fx,
        false, 'DRIP reinvestment', 0);
      v_cash_delta := 0;  -- reinvested, not paid out
    end if;

  -- ── Cash: interest, deposits, withdrawals, fees ────────────────────────────
  elsif v_kind in ('interest', 'deposit', 'withdrawal', 'fee') then
    select * into v_acc from bank_accounts
    where id = (p_event->>'account_id')::uuid and profile_id = p_profile_id
    for update;
    if not found then raise exception 'account not found for this profile'; end if;
    if upper(v_acc.currency) <> v_ccy then
      raise exception 'this account is in %, not %', v_acc.currency, v_ccy;
    end if;
    v_class := 'cash';
    v_asset_id := v_acc.id;

    if v_kind = 'interest' then
      v_gross := (p_event->>'gross')::numeric;
      if v_gross is null or v_gross <= 0 then raise exception 'gross interest must be positive'; end if;
      insert into bank_interest_received (profile_id, account_id, payment_date, gross_amount, tax_withheld, currency, notes, fx_rate_czk)
      values (p_profile_id, v_acc.id, v_date, v_gross, v_tax, v_ccy, v_notes, v_fx);
      v_amount := v_gross;
      v_txn_type := 'interest';
      update bank_accounts set balance = balance + v_gross - v_tax, updated_at = now() where id = v_acc.id;
    else
      v_amount := (p_event->>'amount')::numeric;
      if v_amount is null or v_amount <= 0 then raise exception 'amount must be positive'; end if;
      if v_kind = 'deposit' then
        v_external := true;
      else
        v_amount := -v_amount;
        v_external := v_kind = 'withdrawal';
      end if;
      v_txn_type := v_kind;
      update bank_accounts set balance = balance + v_amount, updated_at = now() where id = v_acc.id;
    end if;
    v_cash_acc := null;  -- already applied to the account itself

  else
    raise exception 'unsupported event: % %', v_class, v_kind;
  end if;

  -- Money that moved without a tracked account came from, or went, outside:
  -- a purchase brings it in, a sale or a payout takes it out. When the user
  -- adjusts the account's balance by hand, nothing crossed the boundary.
  if v_external then v_flow := v_amount;
  elsif v_cash_acc is null and v_class <> 'cash' and not v_self and not v_reinvested then
    v_flow := -v_cash_delta;
  end if;

  -- ── Optional settlement against a bank account ─────────────────────────────
  if v_cash_acc is not null and v_cash_delta <> 0 then
    select * into v_acc from bank_accounts
    where id = v_cash_acc and profile_id = p_profile_id
    for update;
    if not found then raise exception 'settlement account not found for this profile'; end if;
    if upper(v_acc.currency) <> v_ccy then
      raise exception 'settlement account is in %, trade is in %', v_acc.currency, v_ccy;
    end if;
    update bank_accounts set balance = balance + v_cash_delta, updated_at = now() where id = v_acc.id;
  end if;

  insert into transactions (profile_id, txn_date, type, asset_class, symbol, asset_id, quantity, price,
    amount, fee, tax, currency, fx_rate_czk, is_external, counterparty_account_id, notes, flow_czk)
  values (p_profile_id, v_date, v_txn_type, v_class, v_symbol, v_asset_id,
    case when v_kind in ('buy', 'sell', 'split') then v_qty end,
    case when v_kind in ('buy', 'sell') then v_price end,
    v_amount, v_fee, v_tax, v_ccy, v_fx, v_external, v_cash_acc, v_notes, v_flow * v_fx)
  returning id into v_txn_id;

  return jsonb_build_object('transaction_id', v_txn_id, 'asset_id', v_asset_id);
end;
$$;

-- Take back a dividend, coupon or interest entry: ledger row, income log and
-- the balance it was paid into, together. Reinvested payments also bought
-- shares or bonds and are refused.
create or replace function undo_income(p_profile_id uuid, p_transaction_id uuid)
returns void language plpgsql as $$
declare
  t transactions;
  v_log uuid;
  v_acc uuid;
begin
  select * into t from transactions where id = p_transaction_id and profile_id = p_profile_id for update;
  if not found then raise exception 'transaction not found for this profile'; end if;
  if t.type = 'dividend' then
    if exists (select 1 from dividends_received where profile_id = p_profile_id and symbol = t.symbol
        and payment_date = t.txn_date and gross_amount = t.amount and coalesce(drip_shares_added, 0) > 0) then
      raise exception 'this dividend was reinvested - correct the position first';
    end if;
    delete from dividends_received where id = (select id from dividends_received
      where profile_id = p_profile_id and symbol = t.symbol and payment_date = t.txn_date
        and gross_amount = t.amount limit 1) returning id into v_log;
    v_acc := t.counterparty_account_id;
  elsif t.type = 'interest' and t.asset_class = 'cash' and t.asset_id is not null then
    delete from bank_interest_received where id = (select id from bank_interest_received
      where profile_id = p_profile_id and account_id = t.asset_id and payment_date = t.txn_date
        and gross_amount = t.amount limit 1) returning id into v_log;
    -- Only an entry that was logged ever changed the balance.
    if v_log is not null then v_acc := t.asset_id; end if;
  else
    raise exception 'only dividends and account interest can be taken back';
  end if;
  if v_acc is not null then
    update bank_accounts set balance = balance - (t.amount - t.tax), updated_at = now()
    where id = v_acc and profile_id = p_profile_id;
  end if;
  delete from transactions where id = t.id;
end;
$$;

notify pgrst, 'reload schema';
