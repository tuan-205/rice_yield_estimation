import {enhanceSelect,refreshSelects,closeSelects} from './select.js';
import {predictRows,windowFor,windowComplete,aggregateMonthly,validateRow,parseCSV,makeCSV,SEASONS} from './model.js';

const $=id=>document.getElementById(id);
const fmt=(v,d=2)=>v==null||!Number.isFinite(+v)?'—':new Intl.NumberFormat('vi-VN',{minimumFractionDigits:d,maximumFractionDigits:d}).format(+v);
const API_URL_KEY='lua_lab_api_url';
const RECENT_KEY='lua_lab_recent_v1';
const MAX_RECENT=8;
const ARROW_SVG='<svg class="arrow-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12 12 4M4 4h8v8"/></svg>';

let model,history,provinces,comparison,provinceMaps=null,uploaded=[],lastResult=null,apiUrl='',requestId=0,activeFetch=null;
let seasonalMasks=new Map(),seasonalMaskPending=new Map(),activeMapKey='';
let activeMode='history',activeView='estimate';
let recentRuns=[],compareIds=[],compareOpen=false;
let regionCache=new Map(),regionRequestId=0,lastRegionItems=[];
let loadingTimer=null,loadingStart=0,userCancelled=false,toastTimer=null;
let chartPointsMap=new Map(),chartActiveCode='',chartActiveSeason='',chartMeta={width:640,height:180};

const labels={
 adm1_code:'Mã tỉnh',nam:'Năm mùa vụ',mua_vu:'Nhóm vụ',
 temperature_mean_c:'Nhiệt độ trung bình (°C)',temperature_min_c:'Nhiệt độ tháng thấp nhất (°C)',temperature_max_c:'Nhiệt độ tháng cao nhất (°C)',
 rainfall_sum_mm:'Tổng lượng mưa (mm)',rainfall_max_month_mm:'Mưa tháng cao nhất (mm)',rainy_months_100mm:'Tháng có mưa ≥ 100 mm',
 ndvi_mean:'NDVI trung bình',ndvi_max:'NDVI cao nhất',evi_mean:'EVI trung bình',evi_max:'EVI cao nhất',
 vci_mean:'VCI trung bình',vci_min:'VCI thấp nhất',vi_months_available:'Số tháng có dữ liệu VI',
 vi_months_quality80:'Tháng đạt chất lượng ≥ 80%',vi_quality80_ratio:'Tỷ lệ tháng đạt chất lượng',vi_mean_coverage_pct:'Độ phủ pixel trung bình (%)'
};

function readStorage(storage,key){try{return storage?.getItem(key)??null;}catch{return null;}}
function writeStorage(storage,key,value){try{storage?.setItem(key,value);}catch{}}
function removeStorage(storage,key){try{storage?.removeItem(key);}catch{}}

function selection(){return {code:$('province').value,year:+$('year').value,season:$('season').value};}
function provinceName(code){return provinces.find(p=>String(p.adm1_code)===String(code))?.tinh_thanh||String(code);}
function download(name,text,type='text/csv;charset=utf-8'){const url=URL.createObjectURL(new Blob([text],{type}));const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),2000);}

function showToast(message){
 const toast=$('toast');
 if(!toast)return;
 if(toastTimer)clearTimeout(toastTimer);
 toast.textContent=message;
 toast.hidden=false;
 toastTimer=setTimeout(()=>{toast.hidden=true;toastTimer=null;},3200);
 toastTimer.unref?.();
}

function syncURL(){
 if(!provinces?.length)return;
 try{
  const {code,year,season}=selection();
  const params=new URLSearchParams();
  if(activeView!=='estimate')params.set('view',activeView);
  params.set('mode',activeMode);
  if(code)params.set('province',code);
  if(Number.isFinite(year)&&year>0)params.set('year',String(year));
  if(season)params.set('season',season);
  if(activeView==='region'){
   const ry=$('region-year')?.value,rs=$('region-season')?.value;
   if(ry)params.set('ryear',ry);
   if(rs)params.set('rseason',rs);
  }
  const next=`${window.location.pathname}?${params.toString()}${window.location.hash||''}`;
  window.history?.replaceState?.(null,'',next);
 }catch{}
}

function readURLState(){
 try{
  const params=new URLSearchParams(window.location.search||'');
  const rawView=params.get('view');
  const view=['estimate','region','models'].includes(rawView)?rawView:'estimate';
  const rawMode=params.get('mode');
  const mode=rawMode==='new'?'new':'history';
  const rawProvince=params.get('province');
  const province=provinces.some(p=>String(p.adm1_code)===String(rawProvince))?String(rawProvince):null;
  const rawYear=params.get('year');
  const year=rawYear&&/^\d{4}$/.test(rawYear)?+rawYear:null;
  const rawSeason=params.get('season');
  const season=SEASONS[rawSeason]?rawSeason:null;
  const rawRYear=params.get('ryear');
  const ryear=rawRYear&&/^\d{4}$/.test(rawRYear)&&+rawRYear>=2000&&+rawRYear<=2022?+rawRYear:null;
  const rawRSeason=params.get('rseason');
  const rseason=SEASONS[rawRSeason]?rawRSeason:null;
  return {view,mode,province,year,season,ryear,rseason};
 }catch{
  return {view:'estimate',mode:'history',province:null,year:null,season:null,ryear:null,rseason:null};
 }
}

function showView(view,{sync=true}={}){
 activeView=view;
 $('estimate-view').hidden=view!=='estimate';
 $('region-view').hidden=view!=='region';
 $('models-view').hidden=view!=='models';
 $('breadcrumb-current').textContent=view==='estimate'?'Ước lượng':view==='region'?'Toàn vùng ĐBSCL':'Đối chiếu mô hình';
 document.querySelectorAll('[data-view]').forEach(b=>b.classList.toggle('active',b.dataset.view===view));
 closeSelects();
 if(view==='region'&&model)renderRegion();
 if(sync)syncURL();
}

function setButtonLoading(loading){
 const button=$('estimate-button');
 if(!button)return;
 button.disabled=loading;
 button.classList.toggle('is-loading',loading);
 if(loading){
  button.innerHTML='<span class="spinner-sm" aria-hidden="true"></span> Đang xử lý dữ liệu…';
 }else{
  button.innerHTML=`Ước lượng năng suất <span>${ARROW_SVG}</span>`;
 }
}

function formatElapsed(ms){
 const total=Math.max(0,Math.floor(ms/1000));
 const m=String(Math.floor(total/60)).padStart(2,'0');
 const s=String(total%60).padStart(2,'0');
 return `${m}:${s}`;
}

function stopLoadingTimer(){
 if(loadingTimer){clearInterval(loadingTimer);loadingTimer=null;}
 const box=$('gee-loading');
 if(box)box.hidden=true;
}

function startLoadingTimer(isGEE){
 stopLoadingTimer();
 setButtonLoading(true);
 if(!isGEE)return;
 userCancelled=false;
 loadingStart=Date.now();
 const box=$('gee-loading'),elapsed=$('loading-elapsed'),title=$('loading-title');
 if(title)title.textContent='Đang trích xuất dữ liệu từ Google Earth Engine…';
 if(elapsed)elapsed.textContent='Thời gian chờ: 00:00 · Có thể mất 1–3 phút';
 if(box)box.hidden=false;
 loadingTimer=setInterval(()=>{
  if(elapsed)elapsed.textContent=`Thời gian chờ: ${formatElapsed(Date.now()-loadingStart)} · Có thể mất 1–3 phút`;
 },1000);
 loadingTimer.unref?.();
}

function hideTooltip(){
 const tip=$('trend-tooltip');
 if(tip)tip.hidden=true;
 const guide=$('trend-chart')?.querySelector('.chart-guide');
 if(guide)guide.setAttribute('hidden','');
}

function clearResult(){
 const controller=activeFetch;
 activeFetch=null;
 controller?.abort();
 requestId++;
 stopLoadingTimer();
 setButtonLoading(false);
 lastResult=null;
 $('download-result').disabled=true;
 $('result-card').classList.add('error-state');
 $('yield-value').textContent='—';
 $('actual-value').textContent='—';
 $('error-value').textContent='—';
 $('result-location').textContent='Sẵn sàng cho mùa vụ mới';
 $('result-season').textContent='Chọn dữ liệu và nhấn Ước lượng năng suất';
 $('result-source').textContent='Chưa tính';
 for(const id of ['env-temp','env-rain','env-ndvi','env-quality'])$(id).textContent='—';
 $('trend-chart').replaceChildren();
 hideTooltip();
 chartPointsMap.clear();
 $('features-table').querySelector('tbody').replaceChildren();
 $('result-notice').hidden=true;
 const selectedCode=$('province')?.value;
 if(selectedCode)renderProvinceMap(selectedCode,$('season')?.value);
 renderRecentList();
}

function setMode(mode,{sync=true}={}){
 activeMode=mode;
 const historyMode=mode==='history',currentYear=+new Intl.DateTimeFormat('en',{timeZone:'Asia/Ho_Chi_Minh',year:'numeric'}).format(new Date());
 $('mode-history').classList.toggle('selected',historyMode);
 $('mode-history').setAttribute('aria-pressed',String(historyMode));
 $('mode-new').classList.toggle('selected',!historyMode);
 $('mode-new').setAttribute('aria-pressed',String(!historyMode));
 $('year').replaceChildren();
 for(let year=historyMode?2000:2021;year<=(historyMode?2020:currentYear);year++){
  const option=document.createElement('option');option.value=year;option.textContent=year;$('year').append(option);
 }
 $('year').value=String(historyMode?2020:currentYear);
 $('source').replaceChildren();
 for(const [value,label] of historyMode?[['history','Bộ dữ liệu lịch sử'],['upload','CSV do người dùng cung cấp']]:[['gee','Google Earth Engine - qua API']]){
  const option=document.createElement('option');option.value=value;option.textContent=label;$('source').append(option);
 }
 $('source').value=historyMode?'history':'gee';
 $('source-control').hidden=!historyMode;
 $('gee-source-label').hidden=historyMode;
 closeSelects();refreshSelects();updateForm();clearResult();
 if(sync)syncURL();
}

function updateForm(){
 const {year,season}=selection(),w=windowFor(year,season);
 $('window-label').textContent=`${w.start.slice(5)}/${w.start.slice(0,4)} — ${w.end.slice(5)}/${w.end.slice(0,4)}`;
 $('window-subtitle').textContent=`${w.months.length} tháng · ${windowComplete(year,season)?'Cửa sổ đã kết thúc':'Cửa sổ chưa kết thúc'}`;
 const source=$('source').value;
 $('upload-controls').hidden=source!=='upload';
 $('gee-controls').hidden=source!=='gee';
 $('form-message').textContent=!windowComplete(year,season)?`Cần quan sát hết tháng ${w.end.slice(5)}/${year}. Không ước lượng cả vụ bằng dữ liệu chưa hoàn tất.`:(source==='history'&&year>2022?'Bộ dữ liệu hiện có đến 2022. Hãy chọn CSV hoặc GEE cho năm mới.':'');
}

function showPointTooltip(yearKey){
 const pt=chartPointsMap.get(String(yearKey));
 const tip=$('trend-tooltip');
 if(!pt||!tip)return;
 tip.replaceChildren();

 const head=document.createElement('div');
 head.className='chart-tooltip-head';
 const title=document.createElement('span');
 title.textContent=`Năm ${pt.year}`;
 head.append(title);
 if(pt.badge){
  const badge=document.createElement('span');
  badge.className='chart-tooltip-badge';
  badge.textContent=pt.badge;
  head.append(badge);
 }
 tip.append(head);

 const addRow=(labelText,valueText)=>{
  const row=document.createElement('div');
  row.className='chart-tooltip-row';
  const l=document.createElement('span');l.textContent=labelText;
  const v=document.createElement('b');v.textContent=valueText;
  row.append(l,v);
  tip.append(row);
 };

 addRow('Thực tế',pt.actual!=null&&Number.isFinite(pt.actual)?`${fmt(pt.actual)} tấn/ha`:'Chưa có');
 addRow('Mô hình',pt.predicted!=null&&Number.isFinite(pt.predicted)?`${fmt(pt.predicted)} tấn/ha`:'Chưa có');
 if(pt.actual!=null&&Number.isFinite(pt.actual)&&pt.predicted!=null&&Number.isFinite(pt.predicted)){
  addRow('Sai số |Δ|',`${fmt(Math.abs(pt.predicted-pt.actual))} tấn/ha`);
 }
 if(pt.clickable){
  const hint=document.createElement('div');
  hint.className='chart-tooltip-hint';
  hint.textContent=pt.isCurrent?'Đang hiển thị kết quả năm này':'Bấm để kiểm nghiệm năm này';
  tip.append(hint);
 }else if(pt.year>=2021&&pt.year<=2022){
  const hint=document.createElement('div');
  hint.className='chart-tooltip-hint';
  hint.textContent='Thuộc giai đoạn đánh giá 2019–2022';
  tip.append(hint);
 }

 const {width,height}=chartMeta;
 const xRatio=pt.svgX/width,yRatio=pt.svgY/height;
 tip.className='chart-tooltip';
 if(xRatio<0.22)tip.classList.add('align-left');
 else if(xRatio>0.78)tip.classList.add('align-right');
 if(yRatio<0.35)tip.classList.add('place-below');
 tip.style.left=`${(xRatio*100).toFixed(2)}%`;
 tip.style.top=`${(yRatio*100).toFixed(2)}%`;
 tip.hidden=false;

 const guide=$('trend-chart')?.querySelector('.chart-guide');
 if(guide){
  guide.setAttribute('x1',pt.svgX.toFixed(2));
  guide.setAttribute('x2',pt.svgX.toFixed(2));
  guide.removeAttribute('hidden');
 }
}

async function jumpToHistorical(code,year,season){
 setMode('history',{sync:false});
 $('province').value=String(code);
 $('year').value=String(year);
 $('season').value=season;
 $('source').value='history';
 refreshSelects();
 updateForm();
 syncURL();
 await estimate();
}

function renderChart(code,season,predictions,currentPoint=null){
 const rows=history.filter(r=>String(r.adm1_code)===String(code)&&r.mua_vu===season).sort((a,b)=>a.nam-b.nam);
 chartPointsMap.clear();
 hideTooltip();
 if(!rows.length){$('trend-chart').replaceChildren();return;}
 chartActiveCode=String(code);
 chartActiveSeason=season;

 const width=640,height=190,left=34,right=18,top=16,bottom=28;
 chartMeta={width,height};
 const minYear=2000;
 const hasPreds=Array.isArray(predictions)&&predictions.length===rows.length&&predictions.every(v=>Number.isFinite(v));
 const currentYear=currentPoint&&Number.isFinite(+currentPoint.year)?+currentPoint.year:null;
 const currentInRows=Boolean(currentYear!==null&&rows.some(r=>r.nam===currentYear));
 const hasExtraPoint=Boolean(currentYear!==null&&currentPoint&&Number.isFinite(currentPoint.predicted)&&!currentInRows);
 const maxYear=hasExtraPoint&&currentYear>2022?currentYear:2022;

 const allValues=[...rows.map(r=>r.nang_suat_t_ha)];
 if(hasPreds)allValues.push(...predictions);
 if(currentPoint&&Number.isFinite(currentPoint.predicted))allValues.push(currentPoint.predicted);
 if(hasExtraPoint&&currentPoint.actual!=null&&Number.isFinite(currentPoint.actual))allValues.push(currentPoint.actual);

 const lo=Math.floor(Math.min(...allValues)*2)/2-.2;
 const hi=Math.ceil(Math.max(...allValues)*2)/2+.2;
 const x=yr=>left+(yr-minYear)/Math.max(1,maxYear-minYear)*(width-left-right);
 const y=v=>height-bottom-(v-lo)/Math.max(0.01,hi-lo)*(height-top-bottom);
 const line=(vals,yrs)=>vals.map((v,i)=>`${i?'L':'M'}${x(yrs[i]).toFixed(2)},${y(v).toFixed(2)}`).join(' ');

 let svg=`<svg viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">`;
 svg+=`<rect x="${x(2019).toFixed(2)}" y="${top}" width="${Math.max(2,x(2022)-x(2019)).toFixed(2)}" height="${height-top-bottom}" fill="#f5edd6"/>`;
 svg+=`<text x="${((x(2019)+x(2022))/2).toFixed(2)}" y="${top+11}" text-anchor="middle" fill="#9a8858" font-size="9">2019–2022</text>`;

 for(let i=0;i<4;i++){
  const value=lo+(hi-lo)*i/3;
  svg+=`<line x1="${left}" y1="${y(value).toFixed(2)}" x2="${width-right}" y2="${y(value).toFixed(2)}" stroke="#ebe2ca"/><text x="${left-8}" y="${(y(value)+3).toFixed(2)}" text-anchor="end" fill="#8f8973" font-size="10">${fmt(value,1)}</text>`;
 }

 const ticks=maxYear<=2022?[2000,2005,2010,2015,2022]:[2000,2005,2010,2015,2020,maxYear];
 for(const yr of ticks){
  svg+=`<text x="${x(yr).toFixed(2)}" y="${height-7}" text-anchor="middle" fill="#8f8973" font-size="10">${yr}</text>`;
 }

 svg+=`<line class="chart-guide" x1="0" y1="${top}" x2="0" y2="${height-bottom}" hidden/>`;
 const rowYears=rows.map(r=>r.nam);
 svg+=`<path d="${line(rows.map(r=>r.nang_suat_t_ha),rowYears)}" fill="none" stroke="#5c6b26" stroke-width="2.2"/>`;
 if(hasPreds){
  svg+=`<path d="${line(predictions,rowYears)}" fill="none" stroke="#d6a62b" stroke-width="2" stroke-dasharray="5 3"/>`;
 }

 if(hasExtraPoint&&hasPreds&&currentYear>rows[rows.length-1].nam){
  const lastRow=rows[rows.length-1],lastPred=predictions[predictions.length-1];
  svg+=`<line x1="${x(lastRow.nam).toFixed(2)}" y1="${y(lastPred).toFixed(2)}" x2="${x(currentYear).toFixed(2)}" y2="${y(currentPoint.predicted).toFixed(2)}" stroke="#b96b1f" stroke-width="2" stroke-dasharray="3 3"/>`;
 }

 const hitPoints=[];
 rows.forEach((r,i)=>{
  const isCurrent=Boolean(currentYear!==null&&currentYear===r.nam);
  const predVal=isCurrent&&Number.isFinite(currentPoint?.predicted)?currentPoint.predicted:(hasPreds?predictions[i]:null);
  const cx=x(r.nam),cyActual=y(r.nang_suat_t_ha);
  const hasPredVal=predVal!=null&&Number.isFinite(predVal);
  const cyPred=hasPredVal?y(predVal):cyActual;
  const clickable=r.nam>=2000&&r.nam<=2020;
  const badge=isCurrent?'Đang chọn':(r.nam>=2019?'Đánh giá':'');
  const aria=`Năm ${r.nam}: thực tế ${fmt(r.nang_suat_t_ha)}${hasPredVal?`, mô hình ${fmt(predVal)}`:''} tấn/ha`;
  hitPoints.push({
   year:r.nam,actual:r.nang_suat_t_ha,predicted:hasPredVal?predVal:null,
   svgX:cx,svgY:isCurrent?cyPred:cyActual,clickable,isCurrent,badge,aria
  });
  if(hasPredVal){
   svg+=`<circle cx="${cx.toFixed(2)}" cy="${cyPred.toFixed(2)}" r="${isCurrent?4.5:2.2}" fill="${isCurrent?'#b96b1f':'#d6a62b'}" stroke="#fffdf7" stroke-width="${isCurrent?1.5:0.8}"/>`;
  }
  svg+=`<circle cx="${cx.toFixed(2)}" cy="${cyActual.toFixed(2)}" r="${isCurrent?4:2.8}" fill="#5c6b26" stroke="#fffdf7" stroke-width="1"/>`;
  if(isCurrent){
   svg+=`<circle cx="${cx.toFixed(2)}" cy="${cyPred.toFixed(2)}" r="8" fill="none" stroke="#b96b1f" stroke-width="1.5" opacity="0.7"/>`;
  }
 });

 if(hasExtraPoint){
  const cx=x(currentYear),cy=y(currentPoint.predicted);
  const hasActual=currentPoint.actual!=null&&Number.isFinite(currentPoint.actual);
  const badge=currentYear>2022?'Vụ mới':'Đang chọn';
  const aria=`Năm ${currentYear}: dự đoán ${fmt(currentPoint.predicted)} tấn/ha`;
  hitPoints.push({
   year:currentYear,actual:hasActual?currentPoint.actual:null,predicted:currentPoint.predicted,
   svgX:cx,svgY:cy,clickable:false,isCurrent:true,badge,aria
  });
  svg+=`<circle cx="${cx.toFixed(2)}" cy="${cy.toFixed(2)}" r="9" fill="none" stroke="#b96b1f" stroke-width="1.5" opacity="0.7"/>`;
  svg+=`<circle cx="${cx.toFixed(2)}" cy="${cy.toFixed(2)}" r="5" fill="#b96b1f" stroke="#fffdf7" stroke-width="1.8"/>`;
  if(hasActual){
   svg+=`<circle cx="${cx.toFixed(2)}" cy="${y(currentPoint.actual).toFixed(2)}" r="4" fill="#5c6b26" stroke="#fffdf7" stroke-width="1"/>`;
  }
 }

 hitPoints.sort((a,b)=>a.year-b.year);
 const minHitX=left-8,maxHitX=width-right+8,plotH=height-top-bottom;
 hitPoints.forEach((pt,idx)=>{
  chartPointsMap.set(String(pt.year),pt);
  const prevX=idx>0?(hitPoints[idx-1].svgX+pt.svgX)/2:pt.svgX-13;
  const nextX=idx<hitPoints.length-1?(pt.svgX+hitPoints[idx+1].svgX)/2:pt.svgX+13;
  const rxStart=Math.max(minHitX,pt.svgX-13,prevX);
  const rxEnd=Math.min(maxHitX,pt.svgX+13,nextX);
  const rw=Math.max(8,rxEnd-rxStart);
  svg+=`<rect class="chart-hit" x="${rxStart.toFixed(2)}" y="${top}" width="${rw.toFixed(2)}" height="${plotH}" fill="transparent" tabindex="0" role="button" data-year="${pt.year}" data-clickable="${pt.clickable}" aria-label="${pt.aria}"/>`;
  svg+=`<circle class="chart-focus-ring" cx="${pt.svgX.toFixed(2)}" cy="${pt.svgY.toFixed(2)}" r="9" fill="none" stroke="#b96b1f" stroke-width="2" opacity="0"/>`;
 });

 svg+='</svg>';
 $('trend-chart').innerHTML=svg;
 $('trend-chart').setAttribute('aria-label',`Năng suất ${provinceName(code)}, ${SEASONS[season]}, ${minYear}–${maxYear}; đường liền là thực tế, đường đứt là dự đoán.`);
}

function seasonMaskLabel(season){
 return season==='dong_xuan'?'Vùng lúa ĐX 2020':'Vùng lúa HT–TĐ 2020';
}

async function loadSeasonalMask(code,season){
 const key=`${code}_${season}`;
 if(!apiUrl||seasonalMasks.has(key)||seasonalMaskPending.has(key))return;
 const req=(async()=>{
  try{
   const response=await fetch(`${apiUrl}/v1/rice-mask?adm1_code=${encodeURIComponent(code)}&season=${encodeURIComponent(season)}`,{signal:AbortSignal.timeout(45000)});
   if(!response.ok)return;
   const data=await response.json();
   if(data&&typeof data.rice==='string'){
    seasonalMasks.set(key,data);
    if(activeMapKey===key)renderProvinceMap(code,season);
   }
  }catch{}
 })();
 seasonalMaskPending.set(key,req);
 try{await req;}finally{seasonalMaskPending.delete(key);}
}

function renderProvinceMap(code,season=$('season')?.value||'dong_xuan'){
 const host=$('province-map'),box=$('province-map-box'),riceLabel=$('map-rice-label');
 if(!host)return;
 const entry=provinceMaps?.provinces?.[String(code)];
 if(!entry){
  host.replaceChildren();
  if(box)box.hidden=true;
  return;
 }
 if(box)box.hidden=false;
 const key=`${code}_${season}`;
 activeMapKey=key;
 const seasonal=seasonalMasks.get(key);
 const ricePath=seasonal?seasonal.rice:entry.rice;
 const ricePct=seasonal&&Number.isFinite(+seasonal.rice_pct)?+seasonal.rice_pct:entry.rice_pct;
 const labelPrefix=seasonal?seasonMaskLabel(season):'Vùng lúa 2020';
 const viewBox=provinceMaps.meta?.viewBox||'0 0 220 156';
 const clipId='province-clip-'+String(code).replace(/[^0-9a-zA-Z_-]/g,'');
 host.innerHTML=`<svg viewBox="${viewBox}" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><defs><clipPath id="${clipId}"><path d="${entry.boundary}" clip-rule="evenodd"/></clipPath></defs><path class="province-base" d="${entry.boundary}" fill-rule="evenodd"/>${ricePath?`<path class="province-rice" d="${ricePath}" clip-path="url(#${clipId})" fill-rule="evenodd"/>`:''}<path class="province-outline" d="${entry.boundary}"/></svg>`;
 host.setAttribute('aria-label',`Ranh giới tỉnh ${entry.name} và ${labelPrefix.toLowerCase()} (${fmt(ricePct,1)}% diện tích)`);
 if(riceLabel)riceLabel.textContent=`${labelPrefix} (${fmt(ricePct,0)}%)`;
 if(!seasonal&&apiUrl)loadSeasonalMask(code,season);
}

function renderResult(row,sourceLabel,provenance,value,chartPredictions){
 lastResult={row,value,source:sourceLabel,provenance};
 const actual=row.nang_suat_t_ha==null||row.nang_suat_t_ha===''?null:Number(row.nang_suat_t_ha);
 $('result-card').classList.remove('error-state');
 $('result-location').textContent=provinceName(row.adm1_code);
 $('result-season').textContent=`${SEASONS[row.mua_vu]} · ${row.nam}`;
 $('result-source').textContent=sourceLabel;
 renderProvinceMap(row.adm1_code,row.mua_vu);
 $('yield-value').textContent=fmt(value);
 $('actual-value').textContent=actual!==null&&Number.isFinite(actual)?`${fmt(actual)} tấn/ha`:'Chưa có số liệu';
 $('error-value').textContent=actual!==null&&Number.isFinite(actual)?`${fmt(Math.abs(value-actual))} tấn/ha`:'Chưa thể đối chiếu';
 $('download-result').disabled=false;
 $('env-temp').textContent=`${fmt(row.temperature_mean_c,1)} °C`;
 $('env-rain').textContent=`${fmt(row.rainfall_sum_mm,0)} mm`;
 $('env-ndvi').textContent=fmt(row.ndvi_mean,3);
 const w=windowFor(+row.nam,row.mua_vu);
 $('env-quality').textContent=`${row.vi_months_quality80}/${w.months.length}`;

 const body=$('features-table').querySelector('tbody');
 body.replaceChildren();
 for(const key of model.feature_names){
  const tr=document.createElement('tr'),td1=document.createElement('td'),td2=document.createElement('td');
  td1.textContent=labels[key]||key;
  td2.textContent=row[key]==null?'Thiếu · xử lý theo mô hình':typeof row[key]==='number'?fmt(row[key],Number.isInteger(row[key])?0:4):String(row[key]);
  tr.append(td1,td2);body.append(tr);
 }

 const notes=[];
 if(+row.nam>2022)notes.push(`Năm ${row.nam} nằm ngoài giai đoạn đã đánh giá 2019–2022; cần kiểm chứng với số liệu thực tế.`);
 if(sourceLabel==='CSV nhập')notes.push('Dữ liệu do bạn cung cấp; ứng dụng chưa xác minh nguồn và quy trình tạo đặc trưng.');
 if(+row.vi_months_quality80===0)notes.push('Không có tháng vệ tinh đạt chất lượng; đặc trưng VI thiếu được xử lý theo mô hình đã chọn.');
 if(+row.vi_months_quality80<w.months.length)notes.push(`Có ${row.vi_months_quality80}/${w.months.length} tháng vệ tinh đạt độ phủ ≥ 80%.`);
 if(value<=0||value<Math.min(...history.map(r=>r.nang_suat_t_ha))||value>Math.max(...history.map(r=>r.nang_suat_t_ha)))notes.push('Kết quả nằm ngoài khoảng năng suất trong bộ dữ liệu; cần kiểm tra đầu vào trước khi diễn giải.');
 $('result-notice').hidden=!notes.length;
 $('result-notice').textContent=notes.join(' ');

 renderChart(row.adm1_code,row.mua_vu,chartPredictions,{year:+row.nam,predicted:value,actual,source:sourceLabel});
}

function saveRecentStorage(){
 const serializable=recentRuns.map(({chartPredictions,...rest})=>rest);
 writeStorage(window.sessionStorage,RECENT_KEY,JSON.stringify(serializable));
}

function loadRecentStorage(){
 const raw=readStorage(window.sessionStorage,RECENT_KEY);
 if(!raw)return;
 try{
  const parsed=JSON.parse(raw);
  if(Array.isArray(parsed)){
   recentRuns=parsed.filter(x=>x&&typeof x.id==='string'&&x.row&&typeof x.row==='object'&&x.code!=null&&Number.isFinite(+x.year)&&Boolean(SEASONS[x.season])&&typeof x.province==='string'&&typeof x.seasonLabel==='string'&&typeof x.source==='string'&&Number.isFinite(x.value)&&(!x.modelSha||!model?.artifact_sha256||x.modelSha===model.artifact_sha256)).slice(0,MAX_RECENT);
  }
 }catch{recentRuns=[];}
}

function recordRecentRun(entry){
 const id=`${entry.code}_${entry.year}_${entry.season}_${entry.source}`;
 const item={...entry,id,modelSha:model?.artifact_sha256||''};
 recentRuns=[item,...recentRuns.filter(x=>x.id!==id)].slice(0,MAX_RECENT);
 compareIds=compareIds.filter(cid=>recentRuns.some(r=>r.id===cid));
 if(compareIds.length<2)compareOpen=false;
 saveRecentStorage();
 renderRecentList();
}

async function restoreRecentRun(item){
 const wantMode=item.source==='GEE qua API'||item.year>2020?'new':'history';
 if(activeMode!==wantMode)setMode(wantMode,{sync:false});
 if(provinces.some(p=>String(p.adm1_code)===String(item.code)))$('province').value=String(item.code);
 if([...$('year').options].some(o=>+o.value===+item.year))$('year').value=String(item.year);
 if(SEASONS[item.season])$('season').value=item.season;
 if(wantMode==='history')$('source').value=item.source==='CSV nhập'?'upload':'history';
 refreshSelects();
 updateForm();
 syncURL();

 const controller=activeFetch;
 activeFetch=null;
 controller?.abort();
 const token=++requestId;
 stopLoadingTimer();
 setButtonLoading(false);

 let chartPredictions=item.chartPredictions;
 let chartNote='';
 if(!Array.isArray(chartPredictions)||!chartPredictions.length){
  const chartRows=history.filter(r=>String(r.adm1_code)===String(item.code)&&r.mua_vu===item.season).sort((a,b)=>a.nam-b.nam);
  if(chartRows.length){
   try{
    chartPredictions=await predictRows(model,chartRows);
    if(token!==requestId)return;
    item.chartPredictions=chartPredictions;
   }catch(error){
    if(token!==requestId)return;
    chartPredictions=[];
    chartNote=error?.message||'Đã khôi phục kết quả đã lưu, nhưng chưa tải được đường mô hình trên biểu đồ.';
   }
  }else chartPredictions=[];
 }
 $('form-message').textContent=chartNote;
 renderResult(item.row,item.source,item.provenance||{},item.value,chartPredictions);
 renderRecentList();
}

function renderComparePanel(){
 const panel=$('compare-panel');
 if(!compareOpen||compareIds.length!==2){panel.hidden=true;return;}
 const a=recentRuns.find(r=>r.id===compareIds[0]);
 const b=recentRuns.find(r=>r.id===compareIds[1]);
 if(!a||!b){compareOpen=false;panel.hidden=true;return;}

 $('compare-col-a').textContent=`${a.province} · ${a.seasonLabel} ${a.year}`;
 $('compare-col-b').textContent=`${b.province} · ${b.seasonLabel} ${b.year}`;

 const actualOf=x=>x.row.nang_suat_t_ha==null||x.row.nang_suat_t_ha===''?null:Number(x.row.nang_suat_t_ha);
 const errOf=x=>{const ac=actualOf(x);return ac!==null&&Number.isFinite(ac)?Math.abs(x.value-ac):null;};
 const rows=[
  {label:'Nguồn dữ liệu',a:a.source,b:b.source,delta:null,text:true},
  {label:'Năng suất ước lượng (tấn/ha)',a:a.value,b:b.value,d:2},
  {label:'Năng suất thực tế (tấn/ha)',a:actualOf(a),b:actualOf(b),d:2},
  {label:'Sai số tuyệt đối |Δ| (tấn/ha)',a:errOf(a),b:errOf(b),d:2,lowerBetter:true},
  {label:'Nhiệt độ trung bình (°C)',a:a.row.temperature_mean_c,b:b.row.temperature_mean_c,d:2},
  {label:'Tổng lượng mưa (mm)',a:a.row.rainfall_sum_mm,b:b.row.rainfall_sum_mm,d:0},
  {label:'Chỉ số xanh NDVI',a:a.row.ndvi_mean,b:b.row.ndvi_mean,d:3},
  {label:'Chỉ số VCI trung bình',a:a.row.vci_mean,b:b.row.vci_mean,d:1},
  {label:'Tháng vệ tinh đạt ≥ 80%',a:a.row.vi_months_quality80,b:b.row.vi_months_quality80,d:0}
 ];

 const tbody=$('compare-table').querySelector('tbody');
 tbody.replaceChildren();
 for(const r of rows){
  const tr=document.createElement('tr');
  const tdLabel=document.createElement('td');tdLabel.textContent=r.label;
  const tdA=document.createElement('td');
  const tdB=document.createElement('td');
  const tdDiff=document.createElement('td');
  if(r.text){
   tdA.textContent=r.a;tdB.textContent=r.b;tdDiff.textContent='—';tdDiff.className='delta-neutral';
  }else{
   tdA.textContent=fmt(r.a,r.d);
   tdB.textContent=fmt(r.b,r.d);
   if(r.a!=null&&r.b!=null&&Number.isFinite(+r.a)&&Number.isFinite(+r.b)){
    const diff=+r.b-(+r.a);
    const sign=diff>0?'+':diff<0?'−':'';
    tdDiff.textContent=`${sign}${fmt(Math.abs(diff),r.d)}`;
    if(Math.abs(diff)<1e-9)tdDiff.className='delta-neutral';
    else if(r.lowerBetter)tdDiff.className=diff<0?'delta-pos':'delta-neg';
    else tdDiff.className=diff>0?'delta-pos':'delta-neg';
   }else{
    tdDiff.textContent='—';tdDiff.className='delta-neutral';
   }
  }
  tr.append(tdLabel,tdA,tdB,tdDiff);
  tbody.append(tr);
 }
 panel.hidden=false;
}

function renderRecentList(){
 const card=$('recent-card'),list=$('recent-list');
 if(!card||!list)return;
 if(!recentRuns.length){
  card.hidden=true;
  list.replaceChildren();
  $('recent-count').textContent=`0/${MAX_RECENT}`;
  $('compare-recent-btn').disabled=true;
  $('compare-recent-btn').textContent='So sánh (0/2)';
  $('compare-panel').hidden=true;
  compareOpen=false;
  return;
 }

 card.hidden=false;
 $('recent-count').textContent=`${recentRuns.length}/${MAX_RECENT}`;
 list.replaceChildren();
 const currentId=lastResult?`${lastResult.row.adm1_code}_${lastResult.row.nam}_${lastResult.row.mua_vu}_${lastResult.source}`:'';

 for(const item of recentRuns){
  const wrap=document.createElement('div');
  const isSelected=compareIds.includes(item.id);
  wrap.className='recent-item';
  if(isSelected)wrap.classList.add('is-selected');
  if(item.id===currentId)wrap.classList.add('is-current');

  const check=document.createElement('input');
  check.type='checkbox';
  check.className='recent-check';
  check.dataset.recentId=item.id;
  check.checked=isSelected;
  check.setAttribute('aria-label',`Chọn so sánh ${item.province} ${item.seasonLabel} ${item.year}`);
  check.onchange=()=>{
   if(check.checked){
    compareIds=compareIds.filter(id=>id!==item.id);
    if(compareIds.length>=2)compareIds.shift();
    compareIds.push(item.id);
   }else{
    compareIds=compareIds.filter(id=>id!==item.id);
    if(compareIds.length<2)compareOpen=false;
   }
   renderRecentList();
   const refocused=[...document.querySelectorAll('#recent-list .recent-check')].find(el=>el.dataset.recentId===item.id);
   refocused?.focus?.();
  };

  const body=document.createElement('button');
  body.type='button';
  body.className='recent-body';
  body.onclick=()=>restoreRecentRun(item);

  const top=document.createElement('div');
  top.className='recent-top';
  const name=document.createElement('strong');
  name.textContent=`${item.province} · ${item.year}`;
  const yld=document.createElement('span');
  yld.className='recent-yield';
  yld.textContent=`${fmt(item.value)} tấn/ha`;
  top.append(name,yld);

  const meta=document.createElement('div');
  meta.className='recent-meta';
  const seasonSpan=document.createElement('span');
  const actual=item.row.nang_suat_t_ha==null||item.row.nang_suat_t_ha===''?null:Number(item.row.nang_suat_t_ha);
  seasonSpan.textContent=actual!==null&&Number.isFinite(actual)?`${item.seasonLabel} · Thực tế ${fmt(actual)}`:item.seasonLabel;
  const src=document.createElement('span');
  src.className='recent-source';
  src.textContent=item.source;
  meta.append(seasonSpan,src);

  body.append(top,meta);
  wrap.append(check,body);
  list.append(wrap);
 }

 $('compare-recent-btn').textContent=`So sánh (${compareIds.length}/2)`;
 $('compare-recent-btn').disabled=compareIds.length!==2;
 if(compareOpen&&compareIds.length===2)renderComparePanel();
 else $('compare-panel').hidden=true;
}

function resetRegionStats(){
 lastRegionItems=[];
 $('download-region-csv').disabled=true;
 $('region-coverage').textContent='—';
 for(const id of ['region-kpi-max','region-kpi-max-sub','region-kpi-min','region-kpi-min-sub','region-kpi-avg','region-kpi-avg-sub','region-kpi-mae','region-kpi-mae-sub']){
  $(id).textContent='—';
 }
 $('region-missing-note').hidden=true;
 $('region-missing-note').textContent='';
}

async function renderRegion(){
 const year=+$('region-year').value,season=$('region-season').value,sort=$('region-sort').value;
 const token=++regionRequestId;
 const tbody=$('region-table').querySelector('tbody');
 $('region-table-title').textContent=`Xếp hạng tỉnh thành · ${SEASONS[season]} ${year}`;
 $('region-jump-hint').textContent=year<=2020
  ?'Bấm vào tỉnh để mở chi tiết ước lượng'
  :'Năm 2021–2022 thuộc tập đánh giá 2019–2022 (chế độ kiểm nghiệm lịch sử chọn 2000–2020)';
 $('region-message').textContent='';
 $('download-region-csv').disabled=true;

 const key=`${year}_${season}`;
 let items=regionCache.get(key);
 if(!items){
  const rows=history.filter(r=>r.nam===year&&r.mua_vu===season);
  if(!rows.length){
   resetRegionStats();
   tbody.replaceChildren();
   $('region-message').textContent='Không có dữ liệu lịch sử cho mùa vụ này.';
   return;
  }
  $('region-message').textContent='Đang tính toán năng suất toàn vùng…';
  try{
   const preds=await predictRows(model,rows);
   if(token!==regionRequestId)return;
   items=rows.map((row,i)=>{
    const predicted=preds[i];
    const actual=row.nang_suat_t_ha==null||row.nang_suat_t_ha===''?null:Number(row.nang_suat_t_ha);
    const diff=actual!==null&&Number.isFinite(actual)?predicted-actual:null;
    const absError=diff!==null?Math.abs(diff):null;
    return {row,code:String(row.adm1_code),province:provinceName(row.adm1_code),predicted,actual,diff,absError};
   });
   regionCache.set(key,items);
   $('region-message').textContent='';
  }catch(error){
   if(token!==regionRequestId)return;
   resetRegionStats();
   tbody.replaceChildren();
   $('region-message').textContent=error.message||'Không thể tính toán xếp hạng vùng.';
   return;
  }
 }

 const sorted=items.slice().sort((a,b)=>{
  switch(sort){
   case 'pred_asc':return a.predicted-b.predicted;
   case 'actual_desc':return (b.actual??-Infinity)-(a.actual??-Infinity);
   case 'error_desc':return (b.absError??-Infinity)-(a.absError??-Infinity);
   case 'error_asc':return (a.absError??Infinity)-(b.absError??Infinity);
   case 'name_asc':return a.province.localeCompare(b.province,'vi');
   default:return b.predicted-a.predicted;
  }
 });
 lastRegionItems=sorted;
 $('download-region-csv').disabled=!sorted.length;
 $('region-coverage').textContent=`${items.length}/${provinces.length} tỉnh có số liệu`;

 const byPred=items.slice().sort((a,b)=>b.predicted-a.predicted);
 const maxItem=byPred[0],minItem=byPred[byPred.length-1];
 const avgPred=items.reduce((s,x)=>s+x.predicted,0)/items.length;
 const withActual=items.filter(x=>x.actual!==null);
 const avgActual=withActual.length?withActual.reduce((s,x)=>s+x.actual,0)/withActual.length:null;
 const mae=withActual.length?withActual.reduce((s,x)=>s+x.absError,0)/withActual.length:null;

 $('region-kpi-max').textContent=`${fmt(maxItem.predicted)} tấn/ha`;
 $('region-kpi-max-sub').textContent=`${maxItem.province}${maxItem.actual!=null?` · Thực tế ${fmt(maxItem.actual)}`:''}`;
 $('region-kpi-min').textContent=`${fmt(minItem.predicted)} tấn/ha`;
 $('region-kpi-min-sub').textContent=`${minItem.province}${minItem.actual!=null?` · Thực tế ${fmt(minItem.actual)}`:''}`;
 $('region-kpi-avg').textContent=`${fmt(avgPred)} tấn/ha`;
 $('region-kpi-avg-sub').textContent=avgActual!==null?`Trung bình thực tế: ${fmt(avgActual)} tấn/ha`:'Chưa có số liệu thực tế';
 $('region-kpi-mae').textContent=mae!==null?`${fmt(mae,3)} tấn/ha`:'—';
 $('region-kpi-mae-sub').textContent=year<=2018?'Giai đoạn huấn luyện (2000–2018)':'Giai đoạn đánh giá (2019–2022)';

 const presentCodes=new Set(items.map(x=>x.code));
 const missing=provinces.filter(p=>!presentCodes.has(String(p.adm1_code))).map(p=>p.tinh_thanh);
 $('region-missing-note').hidden=!missing.length;
 if(missing.length)$('region-missing-note').textContent=`Chưa có bản ghi trong bộ dữ liệu lịch sử cho vụ này: ${missing.join(', ')}.`;

 const maxBar=Math.max(...items.map(x=>x.predicted),1);
 const selectedCode=$('province').value;
 const canJump=year<=2020;
 tbody.replaceChildren();

 sorted.forEach((item,idx)=>{
  const tr=document.createElement('tr');
  if(canJump)tr.classList.add('is-clickable');
  if(item.code===selectedCode)tr.classList.add('is-active-province');

  const tdRank=document.createElement('td');tdRank.textContent=String(idx+1);
  const tdName=document.createElement('td');tdName.textContent=item.province;

  const tdPred=document.createElement('td');
  const yCell=document.createElement('div');yCell.className='yield-cell';
  const yVal=document.createElement('strong');yVal.textContent=fmt(item.predicted);
  const bar=document.createElement('div');bar.className='mini-bar';
  const fill=document.createElement('div');fill.className='mini-bar-fill';
  fill.style.width=`${Math.max(8,Math.min(100,(item.predicted/maxBar)*100)).toFixed(1)}%`;
  bar.append(fill);yCell.append(yVal,bar);tdPred.append(yCell);

  const tdAct=document.createElement('td');tdAct.textContent=item.actual!==null?fmt(item.actual):'—';

  const tdErr=document.createElement('td');
  if(item.absError!==null){
   const badge=document.createElement('span');
   badge.className=`err-badge ${item.absError<0.3?'err-low':item.absError<0.6?'err-mid':'err-high'}`;
   badge.textContent=fmt(item.absError);
   const signed=document.createElement('span');
   signed.className='err-delta';
   signed.textContent=`(${item.diff>=0?'+':'−'}${fmt(Math.abs(item.diff))})`;
   tdErr.append(badge,signed);
  }else tdErr.textContent='—';

  const tdEnv=document.createElement('td');
  tdEnv.textContent=`${fmt(item.row.temperature_mean_c,1)} °C · ${fmt(item.row.rainfall_sum_mm,0)} mm`;

  const tdAction=document.createElement('td');
  if(canJump){
   const btn=document.createElement('button');
   btn.type='button';
   btn.className='text-button';
   btn.textContent='Chi tiết →';
   btn.onclick=e=>{e.stopPropagation();showView('estimate',{sync:false});jumpToHistorical(item.code,year,season);};
   tdAction.append(btn);
   tr.onclick=()=>{showView('estimate',{sync:false});jumpToHistorical(item.code,year,season);};
  }else{
   const tag=document.createElement('span');
   tag.className='eval-tag';
   tag.textContent='Tập đánh giá';
   tdAction.append(tag);
  }

  tr.append(tdRank,tdName,tdPred,tdAct,tdErr,tdEnv,tdAction);
  tbody.append(tr);
 });
}

async function estimate(event){
 event?.preventDefault();
 const prev=activeFetch;
 activeFetch=null;
 prev?.abort();
 stopLoadingTimer();
 const token=++requestId,{code,year,season}=selection();
 $('form-message').textContent='';
 setButtonLoading(true);
 let fetchTimeout=null,timedOut=false;
 try{
  if(!windowComplete(year,season))throw Error('Cửa sổ vụ chưa kết thúc. Chưa thể dùng mô hình cả vụ để dự báo sớm.');
  let row,source,provenance={};
  switch($('source').value){
   case 'history':
    row=history.find(r=>String(r.adm1_code)===code&&r.nam===year&&r.mua_vu===season);
    if(!row)throw Error('Chưa có bản ghi lịch sử cho lựa chọn này. Hãy cung cấp CSV của tỉnh và vụ tương ứng.');
    source='CSV lịch sử';
    break;
   case 'upload':
    if(!uploaded.length)throw Error('Hãy chọn CSV trước khi ước lượng.');
    if('month' in uploaded[0])row=aggregateMonthly(uploaded,code,year,season);
    else{
     const rows=uploaded.filter(r=>String(Number(r.adm1_code))===code&&+r.nam===year&&r.mua_vu===season);
     if(rows.length!==1)throw Error('CSV cần đúng một dòng đặc trưng cho tỉnh, năm và vụ đã chọn.');
     row=rows[0];
    }
    source='CSV nhập';
    break;
   case 'gee':{
    if(!apiUrl)throw Error('Chưa kết nối API GEE. Hãy mở Dữ liệu & kết nối để cấu hình hoặc chạy bản cục bộ bằng file JSON.');
    startLoadingTimer(true);
    $('form-message').textContent='Đang lấy dữ liệu GEE; việc thống kê vệ tinh có thể mất vài phút.';
    const controller=new AbortController();
    activeFetch=controller;
    fetchTimeout=setTimeout(()=>{timedOut=true;controller.abort();},240000);
    fetchTimeout.unref?.();
    const response=await fetch(`${apiUrl}/v1/monthly`,{
     method:'POST',headers:{'Content-Type':'application/json'},
     body:JSON.stringify({adm1_code:+code,year,season}),signal:controller.signal
    });
    let result={};
    try{result=await response.json();}catch{}
    if(!response.ok)throw Error(result?.detail||`API không lấy được dữ liệu (HTTP ${response.status}).`);
    if(result.provenance?.vci_baseline!=='2000-2015'||result.provenance?.rice_mask_year!==2020)throw Error('Chuẩn VCI hoặc mặt nạ của API không khớp mô hình.');
    row=aggregateMonthly(result.rows,code,year,season);
    source='GEE qua API';
    provenance=result.provenance;
    const loadingTitle=$('loading-title');
    if(loadingTitle)loadingTitle.textContent='Đã nhận dữ liệu GEE · Đang tính toán năng suất…';
    break;
   }
  }
  if(token!==requestId)return;
  validateRow(model,row,provinces.map(p=>String(p.adm1_code)));
  const w=windowFor(year,season);
  if(row.window_start&&row.window_start!==w.start||row.window_end&&row.window_end!==w.end)throw Error('Cửa sổ CSV không khớp mùa vụ.');
  const chartRows=history.filter(r=>String(r.adm1_code)===String(code)&&r.mua_vu===season).sort((a,b)=>a.nam-b.nam);
  const [value,...chartPredictions]=await predictRows(model,[row,...chartRows]);
  if(token!==requestId)return;
  renderResult(row,source,provenance,value,chartPredictions);
  recordRecentRun({
   code:String(row.adm1_code),
   province:provinceName(row.adm1_code),
   year:+row.nam,
   season:row.mua_vu,
   seasonLabel:SEASONS[row.mua_vu],
   source,
   value,
   row,
   provenance,
   chartPredictions,
   savedAt:new Date().toISOString()
  });
  $('form-message').textContent='';
 }catch(error){
  if(token===requestId){
   const cancelled=userCancelled||(!timedOut&&error?.name==='AbortError');
   clearResult();
   $('form-message').textContent=cancelled
    ?'Đã hủy yêu cầu lấy dữ liệu GEE.'
    :(timedOut||error?.name==='TimeoutError')
     ?'API chưa trả kết quả trong thời gian chờ. Hãy thử lại sau hoặc kiểm tra backend GEE.'
     :(error?.message||'Không thể ước lượng với dữ liệu hiện tại.');
  }
 }finally{
  if(fetchTimeout)clearTimeout(fetchTimeout);
  if(token===requestId){
   activeFetch=null;
   userCancelled=false;
   stopLoadingTimer();
   setButtonLoading(false);
  }
 }
}

function renderModels(){
 const tbody=$('model-table').querySelector('tbody');
 comparison.forEach(r=>{
  const tr=document.createElement('tr');
  if(r.selected_for_saving)tr.className='selected-model';
  for(const val of [r.model+(r.selected_for_saving?' · Được chọn':''),fmt(r.MAE_t_ha,4),fmt(r.RMSE_t_ha,4),fmt(r.R2,4),`${r.top3_appearances}/3`]){
   const td=document.createElement('td');td.textContent=val;tr.append(td);
  }
  tbody.append(tr);
 });
 for(const [metric,title,direction] of [['MAE_t_ha','MAE','Thấp hơn tốt hơn'],['RMSE_t_ha','RMSE','Thấp hơn tốt hơn'],['R2','R²','Cao hơn tốt hơn']]){
  const card=document.createElement('section');card.className='card';
  const heading=document.createElement('h2');heading.textContent=`Top 3 · ${title}`;
  const text=document.createElement('p');text.className='input-hint';text.textContent=direction;
  const list=document.createElement('ol');
  comparison.slice().sort((a,b)=>{
   const ra=a[`rank_${metric}`],rb=b[`rank_${metric}`];
   if(Number.isFinite(ra)&&Number.isFinite(rb))return ra-rb;
   return metric==='R2'?b[metric]-a[metric]:a[metric]-b[metric];
  }).slice(0,3).forEach(r=>{
   const item=document.createElement('li');item.textContent=`${r.model} · ${fmt(r[metric],4)}`;list.append(item);
  });
  card.append(heading,text,list);$('top3-cards').append(card);
 }
}

function openData(){$('data-dialog').showModal();}

function parseValidatedAPIUrl(raw){
 let url;
 try{url=new URL(raw);}catch{throw Error('Địa chỉ API chưa hợp lệ. Cần URL đầy đủ bắt đầu bằng https://.');}
 if(url.protocol!=='https:'&&!(url.protocol==='http:'&&['localhost','127.0.0.1'].includes(url.hostname)))throw Error('Dùng địa chỉ HTTPS; HTTP chỉ dành cho localhost.');
 url.pathname=url.pathname.replace(/\/$/,'');
 if(url.search||url.hash||url.username||url.password)throw Error('Địa chỉ API không chứa mật khẩu hoặc tham số bí mật.');
 return url.href.replace(/\/$/,'');
}

function setConnectionDots(connected){
 $('connection-dot')?.classList.toggle('muted',!connected);
 $('gee-controls')?.querySelector('.dot')?.classList.toggle('muted',!connected);
}

async function connectAPI(){
 const raw=$('api-url').value.trim();
 $('api-message').textContent='Đang kiểm tra…';
 try{
  if(!raw)throw Error('Hãy nhập URL backend đã triển khai, hoặc dùng bản cục bộ với file JSON theo hướng dẫn bên dưới.');
  const base=parseValidatedAPIUrl(raw);
  const response=await fetch(`${base}/health`,{signal:AbortSignal.timeout(10000)});
  let body={};
  try{body=await response.json();}catch{}
  if(!response.ok||body.service!=='lua-lab-gee-api')throw Error('Endpoint chưa phải API dữ liệu Lúa Lab.');
  if(!body.gee_configured)throw Error('API đang chạy nhưng chưa cấu hình Project ID và Asset ID ở máy chủ.');
  apiUrl=base;
  writeStorage(window.localStorage,API_URL_KEY,base);
  $('api-message').textContent='Đã kết nối API. Quyền GEE và dữ liệu sẽ được kiểm tra khi thực hiện yêu cầu thật.';
  $('connection-text').textContent='API dữ liệu đã kết nối';
  setConnectionDots(true);
  $('gee-info').textContent='API đã kết nối. Chưa kiểm tra quyền nguồn cho đến khi lấy dữ liệu vụ.';
  const s=selection();if(s.code)renderProvinceMap(s.code,s.season);
 }catch(error){
  apiUrl='';
  removeStorage(window.localStorage,API_URL_KEY);
  $('api-message').textContent=error.name==='TimeoutError'?'API không phản hồi trong 10 giây.':error.message;
  $('connection-text').textContent='GEE chưa kết nối';
  setConnectionDots(false);
  $('gee-info').textContent='Chưa kết nối API dữ liệu. Cấu hình endpoint để lấy dữ liệu thật từ GEE.';
 }
}

async function detectSameServerAPI(){
 try{
  const response=await fetch('/health',{signal:AbortSignal.timeout(2500)});
  if(!response.ok)return false;
  const health=await response.json();
  if(health.service!=='lua-lab-gee-api'||!health.gee_configured)return false;
  apiUrl=window.location.origin;
  $('api-url').value=apiUrl;
  $('connection-text').textContent='GEE cùng máy chủ đã cấu hình';
  setConnectionDots(true);
  $('gee-info').textContent='Tự kết nối backend cùng máy chủ. Quyền nguồn sẽ được kiểm tra khi lấy dữ liệu thật.';
  $('api-message').textContent='Đã tự nhận backend. Không cần nhập địa chỉ API riêng; file JSON được giữ trên máy chủ.';
  const s=selection();if(s.code)renderProvinceMap(s.code,s.season);
  return true;
 }catch{return false;}
}

async function restoreSavedAPI(){
 if(apiUrl)return;
 const saved=readStorage(window.localStorage,API_URL_KEY);
 if(!saved)return;
 let base;
 try{base=parseValidatedAPIUrl(saved);}catch{removeStorage(window.localStorage,API_URL_KEY);return;}
 $('api-url').value=base;
 try{
  const response=await fetch(`${base}/health`,{signal:AbortSignal.timeout(4000)});
  let body={};
  try{body=await response.json();}catch{}
  if(!response.ok||body.service!=='lua-lab-gee-api'||!body.gee_configured)throw Error('invalid');
  apiUrl=base;
  $('connection-text').textContent='API dữ liệu đã kết nối';
  setConnectionDots(true);
  $('gee-info').textContent='Đã khôi phục kết nối API đã lưu. Sẵn sàng lấy dữ liệu vụ.';
  $('api-message').textContent='Đã tự khôi phục kết nối API từ phiên trước.';
  const s=selection();if(s.code)renderProvinceMap(s.code,s.season);
 }catch{
  apiUrl='';
  setConnectionDots(false);
  $('gee-info').textContent='API đã lưu chưa phản hồi. Mở Dữ liệu & kết nối để kiểm tra lại.';
  $('api-message').textContent='API đã lưu chưa phản hồi. Nhấn Kiểm tra kết nối để thử lại.';
 }
}

function setupChartEvents(){
 const chart=$('trend-chart');
 if(!chart)return;
 chart.addEventListener('mouseover',e=>{
  const hit=e.target?.closest?.('.chart-hit');
  if(hit)showPointTooltip(hit.dataset.year);
 });
 chart.addEventListener('focusin',e=>{
  const hit=e.target?.closest?.('.chart-hit');
  if(hit)showPointTooltip(hit.dataset.year);
 });
 chart.addEventListener('mouseout',e=>{
  if(!e.relatedTarget||!chart.contains(e.relatedTarget)||!e.relatedTarget?.closest?.('.chart-hit'))hideTooltip();
 });
 chart.addEventListener('focusout',e=>{
  if(!e.relatedTarget||!chart.contains(e.relatedTarget))hideTooltip();
 });
 const activateHit=hit=>{
  if(!hit)return;
  const yr=+hit.dataset.year;
  if(hit.dataset.clickable==='true'&&yr>=2000&&yr<=2020){
   jumpToHistorical(chartActiveCode,yr,chartActiveSeason);
  }else if(yr>=2021&&yr<=2022){
   showToast('Năm 2021–2022 thuộc tập đánh giá; chế độ kiểm nghiệm lịch sử chọn từ 2000–2020.');
  }
 };
 chart.addEventListener('click',e=>{activateHit(e.target?.closest?.('.chart-hit'));});
 chart.addEventListener('keydown',e=>{
  if(e.key==='Escape'){hideTooltip();return;}
  if(e.key==='Enter'||e.key===' '){
   const hit=e.target?.closest?.('.chart-hit');
   if(hit){e.preventDefault();activateHit(hit);}
  }
 });
}

async function init(){
 try{
  const [data,mapsData]=await Promise.all([
   Promise.all(['model','history','provinces','comparison'].map(async n=>{
    const r=await fetch(`./data/${n}.json`);
    if(!r.ok)throw Error('Không tải được mô hình hoặc dữ liệu.');
    return r.json();
   })),
   fetch('./data/province_maps.json').then(r=>r.ok?r.json():null).catch(()=>null)
  ]);
  [model,history,provinces,comparison]=data;
  provinceMaps=mapsData;
  for(const el of document.querySelectorAll('[data-model-name]'))el.textContent=model.name;
  for(const el of document.querySelectorAll('[data-model-count]'))el.textContent=comparison.length;
  for(const p of provinces){
   const option=document.createElement('option');option.value=p.adm1_code;option.textContent=p.tinh_thanh;$('province').append(option);
  }
  $('province').value='3326';
  for(let yr=2022;yr>=2000;yr--){
   const option=document.createElement('option');option.value=yr;option.textContent=yr;$('region-year').append(option);
  }
  $('region-year').value='2020';

  $('metric-mae').textContent=fmt(model.evaluation_metrics.MAE_t_ha,3);
  $('metric-rmse').textContent=fmt(model.evaluation_metrics.RMSE_t_ha,3);
  $('metric-r2').textContent=fmt(model.evaluation_metrics.R2,3);
  renderModels();

  const urlState=readURLState();
  setMode(urlState.mode,{sync:false});
  if(urlState.province)$('province').value=urlState.province;
  if(urlState.year&&[...$('year').options].some(o=>+o.value===urlState.year))$('year').value=String(urlState.year);
  if(urlState.season)$('season').value=urlState.season;
  if(urlState.ryear)$('region-year').value=String(urlState.ryear);
  if(urlState.rseason)$('region-season').value=urlState.rseason;
  refreshSelects();updateForm();
  renderProvinceMap($('province').value,$('season').value);

  loadRecentStorage();
  renderRecentList();
  setupChartEvents();

  if(activeView==='estimate'&&urlState.view!=='estimate')showView(urlState.view,{sync:false});
  else if(activeView==='region')renderRegion();
  syncURL();

  if(activeMode==='history'&&$('source').value==='history')await estimate();

  const hasSameServer=await detectSameServerAPI();
  if(!hasSameServer)await restoreSavedAPI();
 }catch(error){
  $('form-message').textContent=error.message;
  $('result-location').textContent='Chưa tải được dữ liệu';
  $('estimate-button').disabled=true;
 }
}

for(const id of ['province','year','season','source','region-year','region-season','region-sort'])enhanceSelect($(id));

const toggle=$('sidebar-toggle');
toggle.onclick=()=>{
 const collapsed=document.body.classList.toggle('sidebar-collapsed');
 toggle.setAttribute('aria-expanded',String(!collapsed));
 toggle.setAttribute('aria-label',collapsed?'Mở rộng thanh điều hướng':'Thu gọn thanh điều hướng');
};
if(window.innerWidth<=900){
 document.body.classList.add('sidebar-collapsed');
 toggle.setAttribute('aria-expanded','false');
 toggle.setAttribute('aria-label','Mở rộng thanh điều hướng');
}

$('estimate-form').addEventListener('submit',estimate);
for(const id of ['province','year','season','source'])$(id).addEventListener('change',()=>{
 clearResult();
 if(model){refreshSelects();updateForm();syncURL();}
});
for(const id of ['region-year','region-season','region-sort'])$(id).addEventListener('change',()=>{
 if(model){refreshSelects();if(activeView==='region')renderRegion();syncURL();}
});

$('mode-history').onclick=()=>setMode('history');
$('mode-new').onclick=()=>setMode('new');
document.querySelectorAll('[data-view]').forEach(b=>b.onclick=()=>showView(b.dataset.view));
$('about-model').onclick=()=>showView('models');
for(const id of ['open-data','connection-shortcut','configure-api'])$(id).onclick=openData;
$('close-data').onclick=()=>$('data-dialog').close();
$('test-api').onclick=connectAPI;
$('toggle-features').onclick=()=>{const open=$('features-panel').hidden;$('features-panel').hidden=!open;$('toggle-features').setAttribute('aria-expanded',String(open));};

$('cancel-request').onclick=()=>{
 userCancelled=true;
 const controller=activeFetch;
 activeFetch=null;
 clearResult();
 controller?.abort();
 $('form-message').textContent='Đã hủy yêu cầu lấy dữ liệu GEE.';
 userCancelled=false;
};

$('compare-recent-btn').onclick=()=>{
 if(compareIds.length!==2)return;
 compareOpen=true;
 renderComparePanel();
};
$('close-compare-btn').onclick=()=>{compareOpen=false;$('compare-panel').hidden=true;};
$('clear-recent-btn').onclick=()=>{
 recentRuns=[];compareIds=[];compareOpen=false;
 removeStorage(window.sessionStorage,RECENT_KEY);
 renderRecentList();
};

$('download-region-csv').onclick=()=>{
 if(!lastRegionItems.length)return;
 const year=lastRegionItems[0].row.nam,season=lastRegionItems[0].row.mua_vu;
 const rows=lastRegionItems.map((item,idx)=>({
  rank:idx+1,
  adm1_code:item.code,
  tinh_thanh:item.province,
  nam:item.row.nam,
  mua_vu:item.row.mua_vu,
  predicted_t_ha:item.predicted,
  actual_t_ha:item.actual,
  abs_error_t_ha:item.absError,
  temperature_mean_c:item.row.temperature_mean_c,
  rainfall_sum_mm:item.row.rainfall_sum_mm,
  ndvi_mean:item.row.ndvi_mean,
  model:model.name
 }));
 download(`lua_lab_toan_vung_${year}_${season}.csv`,makeCSV(rows));
};

$('csv-file').onchange=async event=>{
 try{
  const file=event.target.files[0];if(!file)return;
  if(file.size>8*1024*1024)throw Error('CSV tối đa 8 MB.');
  uploaded=parseCSV(await file.text());
  $('upload-info').textContent=`${file.name} · ${uploaded.length} dòng · ${'month' in uploaded[0]?'dữ liệu tháng':'đặc trưng theo vụ'}`;
  if(!('month' in uploaded[0])){
   const first=uploaded[0];
   if(provinces.some(p=>String(p.adm1_code)===String(Number(first.adm1_code))))$('province').value=String(Number(first.adm1_code));
   if([...$('year').options].some(o=>+o.value===+first.nam))$('year').value=first.nam;
   if(SEASONS[first.mua_vu])$('season').value=first.mua_vu;
  }
  refreshSelects();clearResult();updateForm();syncURL();
 }catch(error){uploaded=[];$('form-message').textContent=error.message;}
};

$('download-template').onclick=()=>{
 const row={};for(const name of model.feature_names)row[name]=history[0][name];
 const s=selection();row.adm1_code=s.code;row.nam=s.year;row.mua_vu=s.season;
 for(const k of model.schema.numeric_features)if(k!=='nam')row[k]=null;
 download('lua_lab_mau_dac_trung.csv',makeCSV([row]));
};

$('download-result').onclick=()=>{
 if(!lastResult)return;
 const {row,value,source}=lastResult;
 download(`lua_lab_${row.adm1_code}_${row.nam}_${row.mua_vu}.csv`,makeCSV([{...row,predicted_t_ha:value,model:model.name,source,model_sha256:model.artifact_sha256,estimated_at:new Date().toISOString()}]));
};

init();
