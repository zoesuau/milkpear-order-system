import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {createHash} from 'node:crypto';
import test from 'node:test';
const app=readFileSync(new URL('../app.js',import.meta.url),'utf8');
const seasonal=readFileSync(new URL('../seasonal-shipping.js',import.meta.url),'utf8');
const contracts=JSON.parse(readFileSync(new URL('./unchanged-contracts.json',import.meta.url),'utf8'));
const base={id:'g8',code:'G8',variety:'蔗香梨',grade:'8A',category:'一般禮盒',count:'6顆',price:1200,stock:80,active:true,sortOrder:1,shippingRule:'standard_3',productSeries:'禮盒版',imageUrl:'https://example.com/gift.png'};
const premium={...base,id:'p8',code:'P8',productSeries:'精裝版',price:1500,imageUrl:'https://example.com/premium.png'};
const grade9={...base,id:'g9',code:'G9',grade:'9A',price:1800};
function runtime(){
 const nodes=new Map([['groupShippingError',{textContent:'',hidden:true}]]),inputs=[];
 const doc={readyState:'loading',addEventListener(){},querySelectorAll:s=>s==='.qty-input'?inputs:[],querySelector:()=>null,getElementById:id=>nodes.get(id)||null};
 const c=vm.createContext({document:doc,window:{ORDER_SYSTEM_CONFIG:{line:{},productId:'fixture',customerId:'sanheyuan',environment:'test'}},URL,console,sessionStorage:{getItem(){return null}},alert(){}});
 vm.runInContext(seasonal,c);
 vm.runInContext(app,c);
 vm.runInContext('recordOrderFunnelEvent=()=>{}; scheduleOrderDraftSave=()=>{}; updateOrderSubmitAvailability=()=>{};',c);
 return {c,nodes,inputs};
}
function input(p,value=0){return {dataset:{id:p.id,code:p.code},value:String(value),getAttribute(k){return ({'data-id':p.id,'data-code':p.code,'data-price':String(p.price),'data-shipping-rule':p.shippingRule,'data-category':p.category,'data-stock':String(p.stock),'data-variety':p.variety,'data-level':p.grade,'data-count':p.count})[k]??null}};}
test('same grade packaging merges; other grades and sales categories remain separate',()=>{
 const {c}=runtime();const groups=c.groupPublicProductPackaging([base,premium,grade9,{...base,id:'pair',category:'兩粒禮盒',count:'2顆'}]);
 assert.deepEqual(JSON.parse(JSON.stringify(groups.map(g=>g.map(p=>p.id)))),[['g8','p8'],['g9'],['pair']]);
});
test('missing, unfamiliar and duplicate packaging metadata never hide SKUs or invent options',()=>{
 const {c}=runtime();const ps=[{...base,productSeries:''},{...premium,productSeries:''}];
 assert.equal(c.groupPublicProductPackaging(ps).length,2);
 assert.equal(c.groupPublicProductPackaging([base,{...premium,count:'8顆'}]).length,2,'different counts remain separate as in the current production catalog');
 assert.equal(c.groupPublicProductPackaging([base,{...base,id:'duplicate'},premium]).length,3);
 const html=c.renderPublicProductCard(ps.slice(0,1));assert.match(html,/>禮盒版<\/option>/,'legacy pear SKU retains the current production gift label');
 assert.equal(c.groupPublicProductPackaging([{...base,productSeries:'Ｑ版'},premium]).length,2);
});
test('dropdown contains packaging labels only and every SKU keeps exactly one canonical quantity',()=>{
 const {c}=runtime();const html=c.renderPublicProductCard([base,premium]);
 assert.equal((html.match(/class="qty-input product-direct-input"/g)||[]).length,2);
 assert.match(html,/>禮盒版<\/option>/);assert.match(html,/>精裝版<\/option>/);
 assert.doesNotMatch(html,/<option[^>]*>[^<]*8A/);
 assert.match(html,/data-code="G8"/);assert.match(html,/data-code="P8"/);
});
test('switching packaging changes only visible pane; all quantities survive independently',()=>{
 const {c}=runtime();const panes=[{dataset:{productId:'g8'},hidden:false,value:2},{dataset:{productId:'p8'},hidden:true,value:1}];
 const card={dataset:{packagingGroup:c.getPublicPackagingGroupKey(base)},querySelectorAll:()=>panes,querySelector:()=>select};
 const select={value:'p8',closest:()=>card};c.selectPublicProductPackaging(select);
 assert.equal(panes[0].hidden,true);assert.equal(panes[1].hidden,false);assert.equal(panes[0].value,2);
 assert.match(c.renderPublicProductCard([base,premium]),/value="p8" selected/);
 select.value='g8';c.selectPublicProductPackaging(select);assert.equal(panes[0].hidden,false);assert.equal(panes[1].value,1);
 select.value='not-real';c.selectPublicProductPackaging(select);assert.equal(panes[0].hidden,false);
});
test('API normalization retains optional image/series and rejects unsafe image URLs',()=>{
 const {c}=runtime();assert.equal(c.normalizePublicCatalogProduct(premium).productSeries,'精裝版');
 assert.equal(c.normalizePublicCatalogProduct(premium).imageUrl,premium.imageUrl);
 for(const url of ['javascript:alert(1)','data:image/svg+xml,test','//other.example/a','http://example.com/a','https://user:pass@example.com/a','assets/../secret']) assert.equal(c.normalizePublicProductImageUrl(url),'');
 assert.equal(c.normalizePublicProductImageUrl('assets/test.png'),'assets/test.png');
 const html=c.renderPublicProductCard([{...base,productSeries:'<img src=x onerror=alert(1)>',imageUrl:''}]);assert.doesNotMatch(html,/<img src=x/);
});
test('image failure exposes neutral fallback without touching product controls',()=>{
 const {c}=runtime();const fallback={hidden:true},image={hidden:false,parentElement:{querySelector:()=>fallback}};
 c.handlePublicProductImageError(image);assert.equal(image.hidden,true);assert.equal(fallback.hidden,false);
});
test('both packaging quantities count once; original shipping, subtotal and draft codes remain correct',()=>{
 const {c,inputs,nodes}=runtime();const products=[base,premium];
 c.testProducts=products;vm.runInContext('PUBLIC_PRODUCT_CATALOG=testProducts;',c);
 inputs.push(input(base,2),input(premium,1));
 for(const id of ['subTotal','shippingFee','grandTotal','totalBoxes'])nodes.set(id,{innerText:''});
 c.calculate();assert.equal(nodes.get('subTotal').innerText,'3,900');assert.equal(nodes.get('shippingFee').innerText,'0');assert.equal(nodes.get('grandTotal').innerText,'3,900');assert.equal(nodes.get('totalBoxes').innerText,3);
 assert.deepEqual(JSON.parse(JSON.stringify(c.getSelectedQuantitiesByCode())),{G8:2,P8:1});
 assert.match(c.getProductDisplayLabel(premium),/精裝版/);
 inputs[0].value='0';c.calculate();assert.equal(nodes.get('grandTotal').innerText,'1,650');
});
test('existing stock and two-piece constraints remain, zero-stock variants stay off sale',()=>{
 const {c,inputs}=runtime();c.testProducts=[{...base,stock:2},{...premium,stock:0}];vm.runInContext('PUBLIC_PRODUCT_CATALOG=testProducts;',c);
 assert.equal(c.getActivePublicProducts().length,1);
 inputs.push(input({...base,stock:2}));c.syncAndCalculate('g8',9);assert.equal(inputs[0].value,2);
 assert.equal(c.getTwoPieceSelectionState([{category:'兩粒禮盒',qty:1}]).isComplete,false);
 assert.equal(c.getTwoPieceSelectionState([{category:'兩粒禮盒',qty:2}]).isComplete,true);
 assert.equal(c.calculateShippingFeeByAddress(3,'台北'),0);
 assert.equal(c.calculateShippingFeeByAddress(1,'台北'),150);
});
test('unchanged stock, legacy shipping and quantity contracts match the current production baseline',()=>{
 const names=['syncAndCalculate','calculateShippingFeeByAddress','getTwoPieceSelectionState','getSelectedQuantitiesByCode','applySelectedQuantitiesByCode'];
 for(const name of names){const pattern=new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n\\}`);assert.equal(createHash('sha256').update(app.match(pattern)?.[0]||'').digest('hex'),contracts.functions[name],name);}
});

test('custom group shipping combines packaging quantities with the configured remainder fee',()=>{
 const {c,inputs,nodes}=runtime();const rule=c.encodeGroupShippingRule({name:'測試',revision:1,shipping:{boxes:3,fees:[180,260],offshore:null}});
 const products=[{...base,variety:'測試',shippingRule:rule},{...premium,variety:'測試',shippingRule:rule}];
 c.testProducts=products;vm.runInContext('PUBLIC_PRODUCT_CATALOG=testProducts;',c);
 inputs.push(input(products[0],2),input(products[1],2));
 for(const id of ['subTotal','shippingFee','grandTotal','totalBoxes'])nodes.set(id,{innerText:''});
 c.calculate();assert.equal(nodes.get('subTotal').innerText,'5,400');assert.equal(nodes.get('shippingFee').innerText,'180');assert.equal(nodes.get('grandTotal').innerText,'5,580');
});
test('shared fruit inventory still limits all packaging selections together',()=>{
 const {c}=runtime();const products=[{...base,inventoryUnit:'fruit',stockPoolKey:'pool',unitsPerBox:6,availableUnits:60,stock:10},{...premium,inventoryUnit:'fruit',stockPoolKey:'pool',unitsPerBox:6,availableUnits:60,stock:10}];
 c.testProducts=products;vm.runInContext('PUBLIC_PRODUCT_CATALOG=testProducts;',c);
 assert.equal(c.getAvailableBoxesForSelection(products[0],id=>id==='p8'?8:0),2);
});

test('mandarin packaging has matching photos and keeps different weights separate', () => {
  const {c}=runtime();
  const gift={...base,variety:'日本蜜柑',grade:'5斤',count:'5斤'};
  const q={...gift,id:'q5',productSeries:'Ｑ版',imageUrl:'https://example.com/q.png'};
  const large={...gift,id:'g10',grade:'10斤',count:'10斤'};
  const groups=c.groupPublicProductPackaging([gift,q,large]);
  assert.deepEqual(JSON.parse(JSON.stringify(groups.map(group=>group.map(product=>product.id)))), [['g8','q5'],['g10']]);
  const html=c.renderPublicProductCard([gift,q]);
  assert.match(html,/option value="q5">Q版<\/option>/);
  assert.match(html,/data-variant-id="q5"/);
  assert.match(html,/加入購物車/);
});


test('saved family cover reaches the card independently of each packaging photo', () => {
  const {c}=runtime();
  const coverUrl='https://example.com/cover.png';
  const gift=c.normalizePublicCatalogProduct({...base,coverUrl});
  const other=c.normalizePublicCatalogProduct({...premium,coverUrl});
  assert.equal(gift.coverUrl,coverUrl);
  assert.equal(gift.imageUrl,base.imageUrl);
  const html=c.renderPublicProductCard([gift,other]);
  assert.match(html,/data-photo-kind="cover"/);
  assert.match(html,/data-photo-kind="variant" hidden/);
  assert.match(html,/aria-label="主照片"/);
  assert.equal(c.normalizePublicCatalogProduct({...base,coverUrl:'javascript:alert(1)'}).coverUrl,'');
  const legacy=c.renderPublicProductCard([base,premium]);
  assert.doesNotMatch(legacy,/data-photo-kind="cover"/);
  assert.doesNotMatch(legacy,/data-photo-kind="variant" hidden/);
});

test('mikan mixing instructions follow sellable weights on refresh and fallback', () => {
  const {c,nodes}=runtime();
  const notice={}, legacy={}, note={};
  nodes.set('seasonal-shipping-notice',notice);
  nodes.set('legacy-shipping-notice',legacy);
  nodes.set('legacy-mikan-shipping-note',note);
  const five={...base,variety:'日本蜜柑',count:'5斤',grade:'5斤',shippingRule:'half_6'};
  const ten={...five,id:'ten',count:'10斤',grade:'10斤',shippingRule:'standard_3'};
  const rates={mikan:{main:[150,250,350,0],island:[300,350,350,400]}};
  function render(products, seasonalShippingRates=rates) {
    c.products=products;
    vm.runInContext('PUBLIC_PRODUCT_CATALOG=products.map(normalizePublicCatalogProduct)',c);
    c.applyPublicSiteSettings({seasonalShippingRates});
    return c.groupProductsByVariety(c.getActivePublicProducts()).map(c.renderProductVarietyPanel).join('');
  }
  assert.match(render([five,ten]),/五斤裝和十斤裝可混搭/);
  assert.match(notice.innerHTML,/十斤裝 1 盒相當於五斤裝 2 盒/);
  assert.match(notice.innerHTML,/五斤裝 2 盒加十斤裝 2 盒/);
  for(const other of [[],[{...ten,active:false}],[{...ten,stock:0}],
    [{...ten,count:'30斤',grade:'30斤',shippingRule:'full_1'}]]) {
    assert.doesNotMatch(render([five,...other]),/混搭|十斤/);
    assert.doesNotMatch(notice.innerHTML,/混搭|十斤|30 斤/);
    assert.match(notice.innerHTML,/剩下 2 盒加收 \$150/);
  }
  assert.match(render([ten]),/十斤裝每滿 3 盒免運/);
  assert.doesNotMatch(notice.innerHTML,/混搭|五斤裝 8 盒/);
  render([five,{...ten,stock:0,parentId:'large'},{...ten,id:'q',parentId:'large',stock:null}]);
  assert.match(notice.innerHTML,/混搭/);
  render([five,{...ten,shippingRule:'half_6'}]);
  assert.doesNotMatch(notice.innerHTML,/混搭/);
  render([five,ten],null);
  assert.equal(legacy.hidden,false);
  assert.match(note.textContent,/混搭/);
  render([five],null);
  assert.doesNotMatch(note.textContent,/混搭|十斤/);
  render([],null);
  assert.equal(note.hidden,true);
});
