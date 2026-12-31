import { test, expect, describe } from 'vitest'
import * as T from './transactions'
import * as Rt from './returns'
import * as B from './benchmark'
import * as D from './dividends'
import * as X from './tax'
import * as Bo from './bonds'
import * as Pf from './portfolio'

// Regressions from the December 2026 review. Each failed before its fix.
/* eslint-disable */
let n=0; const tx=(o:any)=>({id:String(n++),fee:0,tax:0,currency:'CZK',fx_rate_czk:1,amount_czk:NaN,is_external:false,asset_class:'stock',created_at:'',...o})
const gain=(l:any)=>T.realizedPL(l).reduce((s:number,x:any)=>s+x.gainCZK,0)
const bf=(h:any,lots:any[],ledger:any[])=>{const r=T.backfillRows({holdings:[{id:'h',symbol:'S',currency:'CZK',purchase_date:'2020-03-02',...h}],lots:lots.map(l=>({holding_id:'h',symbol:'S',...l})),dividends:[],existing:T.existingLedgerCounts(ledger),ledger,rateOn:()=>1,today:'2026-06-01'});return [...ledger,...r.rows.map(tx)]}
const sell=(q:number,a:number,d='2026-05-04')=>tx({type:'sell',symbol:'S',txn_date:d,quantity:q,amount:a,created_at:d})
describe('review 2026-12',()=>{
 test('crypto case',()=>expect(gain([tx({type:'buy',symbol:'BITCOIN',txn_date:'2024-01-05',quantity:1,amount:-100}),tx({type:'sell',symbol:'bitcoin',txn_date:'2025-01-05',quantity:1,amount:110})])).toBeCloseTo(10))
 test('backfill split',()=>{const l=bf({shares:40,avg_price:100},[{shares:40,purchase_price:100,purchase_date:'2020-03-02'}],[tx({type:'split',symbol:'S',txn_date:'2024-01-02',quantity:4,amount:0})]);expect(gain([...l,sell(40,4800)])).toBeCloseTo(800)})
 test('backfill residual price',()=>{const l=bf({shares:20,avg_price:150},[{shares:10,purchase_price:200,purchase_date:'2024-03-04'}],[tx({type:'buy',symbol:'S',txn_date:'2024-03-04',quantity:10,amount:-2000})]);expect(gain([...l,sell(20,4000)])).toBeCloseTo(1000)})
 test('backfill after partial sale',()=>{const l=bf({shares:6,avg_price:100},[],[sell(4,480,'2025-02-03')]);expect(gain([...l,sell(6,720)])).toBeCloseTo(200)})
 test('backfill sale + split + later lot',()=>{ // 10@100; sell 4@120; split 2 -> 12@50; buy 12@80 -> 24@65; sell 24@90
   const l=bf({shares:24,avg_price:65},[{shares:12,purchase_price:80,purchase_date:'2025-03-03'}],[sell(4,480,'2023-02-01'),tx({type:'split',symbol:'S',txn_date:'2024-01-02',quantity:2,amount:0}),tx({type:'buy',symbol:'S',txn_date:'2025-03-03',quantity:12,amount:-960})]);expect(gain([...l,sell(24,2160)])).toBeCloseTo(80+(24*90-600-960))})
 test('late deposit twr',()=>{const f=T.externalFlows([tx({type:'deposit',asset_class:'cash',asset_id:'a',is_external:true,amount:3e5,txn_date:'2026-12-20',created_at:'2026-12-25T10:00:00Z'})]);const v=(d:string,x:number)=>({date:d,value:x});const r=Rt.periodPL([v('2026-12-01',1e6),v('2026-12-20',1e6),v('2026-12-24',1e6),v('2026-12-25',1.3e6),v('2026-12-31',1.3e6)],v('2026-12-01',1e6),f)!;expect(r.pl).toBeCloseTo(0);expect(r.plPct).toBeCloseTo(0)})
 test('ytd holiday start',()=>{const p=(d:string,c:number)=>({id:d,symbol:'S',price_date:d,close:c,currency:'CZK'}) as any;expect(B.benchmarkReturn([p('2025-12-31',400),p('2026-01-02',412),p('2026-01-05',412)],{'2026-01-01':1},'2026-01-01','2026-01-05')).toBeCloseTo(.03)
   const s=B.shadowPortfolio([{date:'2026-01-04',amountCZK:1e5}],[p('2026-01-02',10),p('2026-01-05',10)],{'2026-01-01':1},{openingValueCZK:1e6,from:'2026-01-03'});expect(s[s.length-1].valueCZK).toBeCloseTo(1.1e6)})
 test('drip shares after sale',()=>{const s=D.sharesAsOf({shares:60},[],'2026-03-01',[{type:'sell',txn_date:'2026-03-10',quantity:40}]);expect(s.atDate).toBe(100)})
 test('drip shares across split',()=>{const s=D.sharesAsOf({shares:120},[],'2026-03-01',[{type:'sell',txn_date:'2026-03-10',quantity:40},{type:'split',txn_date:'2026-03-20',quantity:2}]);expect(s.atDate).toBe(100)})
 test('tax limit combined',()=>{const v=X.czechTaxView([tx({type:'sell',symbol:'A',txn_date:'2026-02-02',quantity:1,amount:8e4}),tx({type:'sell',asset_class:'bond',symbol:'B',txn_date:'2026-02-02',quantity:1,amount:8e4})] as any,2026);expect(v.map(x=>x.underProceedsLimit)).toEqual([false,false])})
 const bond=(o:any)=>({id:'b',isin:'X',name:'b',issuer_type:'corporate',currency:'CZK',face_value:1000,quantity:100,coupon_rate:.05,coupon_freq:2,coupon_type:'fixed',day_count:'30E/360',issue_date:'2020-01-31',maturity_date:'2027-01-31',purchase_clean_price_pct:100,is_active:true,...o}) as any
 test('coupon next 12m',()=>{const p=Pf.buildPositions({holdings:[],bankAccounts:[{id:'t',name:'t',institution:'',account_type:'fixed_deposit',balance:1000,currency:'CZK',interest_rate:.05,maturity_date:'2026-06-01',liquidity_tier:null} as any],cryptoHoldings:[],realEstate:[],bondHoldings:[bond({})]} as any,{CZK:1},{getPrice:(_:any,f:any)=>f,quotes:{}} as any,{getPrice:(_:any,f:any)=>f} as any,'2026-12-31');expect(p.find((x:any)=>x.assetClass==='bond')!.annualIncomeCZK).toBeCloseTo(2500);expect(p.find((x:any)=>x.assetClass==='cash')!.annualIncomeCZK).toBe(0)})
 test('short first coupon',()=>{const y=Bo.yieldToMaturity(bond({coupon_rate:.04,coupon_freq:1,issue_date:'2026-10-01',maturity_date:'2028-01-01'}),100,'2026-10-01');expect(y).toBeGreaterThan(.038);expect(y).toBeLessThan(.042)})
})
test('logged match',()=>{const m=D.loggedMatch,l=(p:string,e:string|null=null)=>[{payment_date:p,ex_date:e}];expect(m({payDate:'2026-04-01',exDate:'2026-03-13'},l('2026-04-02'))).toBe('maybe');expect(m({payDate:'2026-04-01',exDate:'2026-03-13'},l('2026-04-02','2026-03-13'))).toBe('yes');expect(m({payDate:'2026-02-09',exDate:null},l('2026-02-15'))).toBe('maybe');expect(m({payDate:'2026-04-01',exDate:null},l('2026-01-02'))).toBe('no')})
