import {mockPrediction} from './prediction-fixture.mjs';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';

const html=fs.readFileSync(new URL('../dist/index.html',import.meta.url),'utf8');
const readData=name=>JSON.parse(fs.readFileSync(new URL(`../dist/data/${name}.json`,import.meta.url),'utf8'));

function makeMonthly2026(code=3326){
 const months=['2025-11','2025-12','2026-01','2026-02','2026-03','2026-04'];
 const days={11:30,12:31,1:31,2:28,3:31,4:30};
 return months.map(month=>({
  adm1_code:code,month,
  temperature_c:26.8,rainfall_mm:85,
  ndvi_trailing3:0.65,evi_trailing3:0.46,vci:58,coverage_pct:95,
  era5_days:days[+month.slice(5)],chirps_days:days[+month.slice(5)],
  rice_mask_year:2020,vci_baseline_years:'2000-2015'
 }));
}

function attachDomGlobals(dom){
 globalThis.window=dom.window;
 globalThis.document=dom.window.document;
 globalThis.URL=dom.window.URL;
 globalThis.Event=dom.window.Event;
 dom.window.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
 dom.window.HTMLDialogElement.prototype.close=function(){this.open=false;};
}

const until=async fn=>{
 for(let i=0;i<150;i++){if(fn())return;await new Promise(r=>setTimeout(r,20));}
 throw Error('UI timeout');
};

// --- Pass 1: URL restore, interactive chart, regional overview, recent history & compare, GEE cancel & 2026 chart ---
{
 const dom=new JSDOM(html,{url:'https://test.example/?mode=history&province=3343&year=2018&season=he_thu-thu_dong'});
 attachDomGlobals(dom);
 const $=id=>document.getElementById(id);

 let monthlyCalls=0;
 let riceMaskCalls=0;
 let holdMonthly=true;
 globalThis.fetch=async (url,options={})=>{
  const s=String(url);
  if(s.endsWith('/v1/predict')){
   const body=JSON.parse(options.body);
   if(body.rows.some(r=>+r.nam>2022)){
    const [first,...rest]=body.rows;
    const restPreds=rest.length?(await (await mockPrediction({body:JSON.stringify({rows:rest})})).json()).predictions:[];
    return {ok:true,json:async()=>({...readData('reference'),predictions:[6.85,...restPreds]})};
   }
   return mockPrediction(options);
  }
  if(s==='/health')return {ok:false};
  if(s==='https://gee-api.example/health'){
   return {ok:true,json:async()=>({service:'lua-lab-gee-api',gee_configured:true})};
  }
  if(s==='https://bad-api.example/health'){
   return {ok:false,status:502,json:async()=>{throw new SyntaxError('Unexpected token <');}};
  }
  if(s.startsWith('https://gee-api.example/v1/rice-mask')){
   riceMaskCalls++;
   const u=new URL(s);
   const season=u.searchParams.get('season');
   return {
    ok:true,
    json:async()=>({
     adm1_code:+u.searchParams.get('adm1_code'),
     season,
     year:2020,
     rice_pct:season==='dong_xuan'?61.4:53.2,
     rice:season==='dong_xuan'?'M50,50L150,50L150,110L50,110Z':'M40,40L120,40L120,100L40,100Z'
    })
   };
  }
  if(s==='https://gee-api.example/v1/monthly'){
   monthlyCalls++;
   if(holdMonthly){
    return new Promise((resolve,reject)=>{
     const onAbort=()=>{
      const err=new Error('Aborted');
      err.name='AbortError';
      reject(err);
     };
     if(options.signal?.aborted)return onAbort();
     options.signal?.addEventListener('abort',onAbort,{once:true});
    });
   }
   return {
    ok:true,
    json:async()=>({
     rows:makeMonthly2026(3326),
     provenance:{source:'Google Earth Engine',vci_baseline:'2000-2015',rice_mask_year:2020}
    })
   };
  }
  return {ok:true,json:async()=>readData(s.split('/').pop().replace('.json',''))};
 };

 await import('../dist/app.js');
 await until(()=>$('yield-value').textContent!=='—');

 // Option 6: URL params restored initial state
 assert.equal($('province').value,'3343');
 assert.equal($('year').value,'2018');
 assert.equal($('season').value,'he_thu-thu_dong');
 assert.equal($('result-location').textContent,'Đồng Tháp');
 assert.match($('result-season').textContent,/2018/);

 // Province boundary + rice mask map rendered for Đồng Tháp (3343)
 const dtBase=document.querySelector('#province-map svg .province-base');
 const dtRice=document.querySelector('#province-map svg .province-rice');
 const dtOutline=document.querySelector('#province-map svg .province-outline');
 assert.ok(dtBase?.getAttribute('d'),'Province base boundary path should exist');
 assert.ok(dtRice?.getAttribute('d'),'Province rice mask path should exist');
 assert.ok(dtOutline?.getAttribute('d'),'Province outline path should exist');
 assert.match($('map-rice-label').textContent,/Vùng lúa.*\(\d+%\)/);
 const dtOutlineD=dtOutline.getAttribute('d');

 // Option 2: Interactive chart hover tooltip, focus ring, keyboard focus/Escape & click-to-jump
 assert.ok(document.querySelector('#trend-chart .chart-hit + .chart-focus-ring'),'Chart should render .chart-focus-ring after .chart-hit');
 assert.equal(document.querySelectorAll('#trend-chart .chart-hit title').length,0,'Chart hit targets must not have native <title>');
 const hit2018=document.querySelector('#trend-chart .chart-hit[data-year="2018"]');
 assert.ok(hit2018,'Chart should render interactive hit area for active year 2018');
 hit2018.dispatchEvent(new dom.window.Event('focusin',{bubbles:true}));
 assert.equal($('trend-tooltip').hidden,false);
 assert.match($('trend-tooltip').textContent,/Đang hiển thị kết quả năm này/);
 hit2018.dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
 assert.equal($('trend-tooltip').hidden,true);

 const hit2015=document.querySelector('#trend-chart .chart-hit[data-year="2015"]');
 assert.ok(hit2015,'Chart should render interactive hit circle for 2015');
 hit2015.dispatchEvent(new dom.window.MouseEvent('mouseover',{bubbles:true}));
 assert.equal($('trend-tooltip').hidden,false);
 assert.match($('trend-tooltip').textContent,/Năm 2015/);
 assert.match($('trend-tooltip').textContent,/Bấm để kiểm nghiệm năm này/);
 hit2015.dispatchEvent(new dom.window.MouseEvent('mouseout',{bubbles:true}));
 assert.equal($('trend-tooltip').hidden,true);

 hit2015.dispatchEvent(new dom.window.MouseEvent('click',{bubbles:true}));
 await until(()=>$('year').value==='2015'&&$('result-season').textContent.includes('2015'));
 assert.match(dom.window.location.search,/year=2015/);

 // Top 3 RMSE & R² cards must reflect StackingDiverseRidge, GradientBoosting, XGBoost
 const top3Cards=[...document.querySelectorAll('#top3-cards .card')];
 assert.equal(top3Cards.length,3);
 assert.match(top3Cards[1].textContent,/Top 3 · RMSE.*StackingDiverseRidge.*GradientBoosting.*XGBoost/s);
 assert.match(top3Cards[2].textContent,/Top 3 · R².*StackingDiverseRidge.*GradientBoosting.*XGBoost/s);

 // Option 3: Regional overview 13 provinces
 document.querySelector('[data-view="region"]').click();
 assert.equal($('region-view').hidden,false);
 assert.equal($('estimate-view').hidden,true);
 await until(()=>document.querySelectorAll('#region-table tbody tr').length===13);
 assert.equal($('region-coverage').textContent,'13/13 tỉnh có số liệu');
 assert.notEqual($('region-kpi-max').textContent,'—');
 assert.notEqual($('region-kpi-mae').textContent,'—');

 // Test 12-province year (2000) shows missing province note
 $('region-year').value='2000';
 $('region-year').dispatchEvent(new dom.window.Event('change'));
 await until(()=>document.querySelectorAll('#region-table tbody tr').length===12);
 assert.equal($('region-missing-note').hidden,false);
 assert.match($('region-missing-note').textContent,/Hậu Giang/);

 // Sort alphabetically -> An Giang first
 $('region-sort').value='name_asc';
 $('region-sort').dispatchEvent(new dom.window.Event('change'));
 const firstRowName=document.querySelector('#region-table tbody tr td:nth-child(2)').textContent;
 assert.equal(firstRowName,'An Giang');

 // Click row to jump back to estimate view
 document.querySelector('#region-table tbody tr.is-clickable').click();
 await until(()=>$('estimate-view').hidden===false&&$('province').value==='3326'&&$('year').value==='2000'&&$('yield-value').textContent!=='—');
 assert.equal($('result-location').textContent,'An Giang');
 const agOutlineD=document.querySelector('#province-map svg .province-outline')?.getAttribute('d');
 assert.ok(agOutlineD&&agOutlineD!==dtOutlineD,'Province map outline should update to An Giang');
 assert.match($('province-map').getAttribute('aria-label'),/An Giang/);

 // Option 4: Recent runs & 2-run comparison
 assert.equal($('recent-card').hidden,false);
 assert.equal(document.querySelectorAll('#recent-list .recent-item').length,3);

 // Restore Đồng Tháp 2018 via recent list
 const recentButtons=[...document.querySelectorAll('#recent-list .recent-body')];
 const dt2018Btn=recentButtons.find(b=>b.textContent.includes('Đồng Tháp · 2018'));
 assert.ok(dt2018Btn);
 dt2018Btn.click();
 await until(()=>$('result-location').textContent==='Đồng Tháp'&&$('year').value==='2018');

 // Select 2 runs to compare
 const checks=document.querySelectorAll('#recent-list .recent-check');
 checks[0].checked=true;checks[0].dispatchEvent(new dom.window.Event('change'));
 checks[1].checked=true;checks[1].dispatchEvent(new dom.window.Event('change'));
 assert.equal($('compare-recent-btn').disabled,false);
 assert.equal($('compare-recent-btn').textContent,'So sánh (2/2)');
 $('compare-recent-btn').click();
 assert.equal($('compare-panel').hidden,false);
 assert.equal(document.querySelectorAll('#compare-table tbody tr').length,9);

 // Clear recent history
 $('clear-recent-btn').click();
 assert.equal($('recent-card').hidden,true);

 // Option 6: Persist remote API URL in localStorage
 $('open-data').click();
 $('api-url').value='https://gee-api.example/';
 $('test-api').click();
 await until(()=>$('api-message').textContent.includes('Đã kết nối API'));
 assert.equal(dom.window.localStorage.getItem('lua_lab_api_url'),'https://gee-api.example');
 assert.equal(document.querySelector('#gee-controls .dot').classList.contains('muted'),false);
 $('close-data').click();

 // Seasonal 2020 rice mask switches between Đông xuân and Hè thu – Thu đông and caches responses
 $('season').value='dong_xuan';
 $('season').dispatchEvent(new dom.window.Event('change'));
 await until(()=>$('map-rice-label').textContent.includes('Vùng lúa ĐX 2020'));
 assert.equal(document.querySelector('#province-map svg .province-rice')?.getAttribute('d'),'M50,50L150,50L150,110L50,110Z');
 $('season').value='he_thu-thu_dong';
 $('season').dispatchEvent(new dom.window.Event('change'));
 await until(()=>$('map-rice-label').textContent.includes('Vùng lúa HT–TĐ 2020'));
 assert.equal(document.querySelector('#province-map svg .province-rice')?.getAttribute('d'),'M40,40L120,40L120,100L40,100Z');
 const callsBeforeCacheCheck=riceMaskCalls;
 $('season').value='dong_xuan';
 $('season').dispatchEvent(new dom.window.Event('change'));
 await until(()=>$('map-rice-label').textContent.includes('Vùng lúa ĐX 2020'));
 assert.equal(riceMaskCalls,callsBeforeCacheCheck);

 // Option 7: GEE loading indicator & Cancel button
 $('mode-new').click();
 $('province').value='3326';
 $('year').value='2026';
 $('season').value='dong_xuan';
 $('province').dispatchEvent(new dom.window.Event('change'));
 $('estimate-form').dispatchEvent(new dom.window.Event('submit',{cancelable:true}));
 await until(()=>$('gee-loading').hidden===false&&$('estimate-button').disabled===true);
 assert.equal(monthlyCalls,1);

 $('cancel-request').click();
 assert.equal($('gee-loading').hidden,true);
 assert.equal($('estimate-button').disabled,false);
 assert.match($('form-message').textContent,/Đã hủy yêu cầu/);
 assert.equal($('yield-value').textContent,'—');

 // Option 2 + Option 4: Successful 2026 GEE prediction plots 2026 on chart and restores without re-fetching GEE
 holdMonthly=false;
 $('estimate-form').dispatchEvent(new dom.window.Event('submit',{cancelable:true}));
 await until(()=>$('yield-value').textContent!=='—'&&$('result-season').textContent.includes('2026'));
 assert.equal(monthlyCalls,2);
 assert.ok(document.querySelector('#trend-chart .chart-hit[data-year="2026"]'),'Chart should include 2026 point');

 // Switch away to history then restore 2026 GEE run from recent list -> must NOT increment monthlyCalls
 $('mode-history').click();
 const geeBtn=[...document.querySelectorAll('#recent-list .recent-body')].find(b=>b.textContent.includes('2026'));
 assert.ok(geeBtn);
 geeBtn.click();
 await until(()=>$('yield-value').textContent!=='—'&&$('result-season').textContent.includes('2026'));
 assert.equal(monthlyCalls,2);

 // Failed connectAPI resets #gee-controls .dot & #gee-info cleanly even on non-JSON response
 $('open-data').click();
 $('api-url').value='https://bad-api.example/';
 $('test-api').click();
 await until(()=>$('connection-text').textContent==='GEE chưa kết nối');
 assert.equal(document.querySelector('#gee-controls .dot').classList.contains('muted'),true);
 assert.match($('gee-info').textContent,/Chưa kết nối API dữ liệu/);
 assert.match($('api-message').textContent,/Endpoint chưa phải API dữ liệu/);
 $('close-data').click();
}

// --- Pass 2: Reload page with saved localStorage API URL restores connection ---
{
 const dom2=new JSDOM(html,{url:'https://test.example/'});
 dom2.window.localStorage.setItem('lua_lab_api_url','https://gee-api.example');
 attachDomGlobals(dom2);
 const $=id=>document.getElementById(id);

 globalThis.fetch=async (url,options={})=>{
  const s=String(url);
  if(s.endsWith('/v1/predict'))return mockPrediction(options);
  if(s==='/health')return {ok:false};
  if(s==='https://gee-api.example/health')return {ok:true,json:async()=>({service:'lua-lab-gee-api',gee_configured:true})};
  return {ok:true,json:async()=>readData(s.split('/').pop().replace('.json',''))};
 };

 await import('../dist/app.js?reload=2');
 await until(()=>$('connection-text').textContent==='API dữ liệu đã kết nối');
 assert.equal($('api-url').value,'https://gee-api.example');
}

// --- Pass 3: Reload directly on ?view=region&ryear=2005&rseason=he_thu-thu_dong & graceful restoreRecentRun on predict error ---
{
 const dom3=new JSDOM(html,{url:'https://test.example/?view=region&ryear=2005&rseason=he_thu-thu_dong'});
 const historyRows=readData('history');
 const seedRow=historyRows.find(r=>String(r.adm1_code)==='3343'&&r.nam===2016&&r.mua_vu==='dong_xuan');
 assert.ok(seedRow);
 dom3.window.sessionStorage.setItem('lua_lab_recent_v1',JSON.stringify([{
  id:'3343_2016_dong_xuan_CSV lịch sử',
  code:'3343',
  province:'Đồng Tháp',
  year:2016,
  season:'dong_xuan',
  seasonLabel:'Đông xuân',
  source:'CSV lịch sử',
  value:6.42,
  row:seedRow,
  provenance:{}
 }]));
 attachDomGlobals(dom3);
 const $=id=>document.getElementById(id);

 let failPredict=false;
 globalThis.fetch=async (url,options={})=>{
  const s=String(url);
  if(s.endsWith('/v1/predict')){
   if(failPredict)return {ok:false,json:async()=>({detail:'Predict offline'})};
   return mockPrediction(options);
  }
  if(s==='/health')return {ok:false};
  return {ok:true,json:async()=>readData(s.split('/').pop().replace('.json',''))};
 };

 await import('../dist/app.js?reload=3');
 await until(()=>$('region-view').hidden===false&&document.querySelectorAll('#region-table tbody tr').length===13);
 assert.equal($('breadcrumb-current').textContent,'Toàn vùng ĐBSCL');
 assert.equal($('region-year').value,'2005');
 assert.equal($('region-season').value,'he_thu-thu_dong');

 // Switch to estimate view and click seeded recent item while /v1/predict fails -> cached value still renders
 document.querySelector('[data-view="estimate"]').click();
 assert.equal($('estimate-view').hidden,false);
 failPredict=true;
 const dt2016Btn=[...document.querySelectorAll('#recent-list .recent-body')].find(b=>b.textContent.includes('Đồng Tháp · 2016'));
 assert.ok(dt2016Btn);
 dt2016Btn.click();
 await until(()=>$('result-location').textContent==='Đồng Tháp'&&$('result-season').textContent.includes('2016'));
 assert.notEqual($('yield-value').textContent,'—');
 assert.match($('form-message').textContent,/Predict offline/);
}

console.log('PASS: interactive chart, 13-province region view, recent runs & A/B compare, URL/localStorage persistence, GEE loading & cancel.');
