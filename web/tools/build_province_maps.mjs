/**
 * Build static province boundary + 2020 rice mask SVG paths for the 13 Mekong Delta provinces.
 * Zero external dependencies: parses GeoJSON boundaries and BigTIFF LZW rice raster directly.
 */
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const DEFAULT_GEOJSON='C:/Users/ascha/.gemini/antigravity/brain/2e9f17e6-f50a-4af7-81e5-a5199b6f2353/scratch/geoBoundaries-VNM-ADM1.geojson';
const PROVINCES_CSV=path.join(ROOT,'data/interim/mekong_province_codes.csv');
const RICE_TIF=path.join(ROOT,'data/raw/satellite/rice_spatial_distribution.tif');
const OUT_JSON=path.join(ROOT,'web/dist/data/province_maps.json');

const VIEWBOX_W=220;
const VIEWBOX_H=156;
const PAD=5;
const RICE_THRESHOLD=0.6;

function normalizeName(name){
 return String(name||'')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g,'')
  .replace(/[đĐ]/g,'d')
  .toLowerCase()
  .replace(/[-_]+/g,' ')
  .replace(/\b(tinh|thanh pho|tp|city|province)\b/g,' ')
  .replace(/\s+/g,' ')
  .trim();
}

function parseProvinceCSV(filePath){
 const lines=fs.readFileSync(filePath,'utf8').trim().split(/\r?\n/);
 const headers=lines.shift().split(',').map(s=>s.trim());
 return lines.filter(Boolean).map(line=>{
  const cols=line.split(',').map(s=>s.trim());
  const row={};
  headers.forEach((h,i)=>{row[h]=cols[i];});
  return row;
 });
}

function ringSignedArea(ring){
 let sum=0;
 for(let i=0;i<ring.length;i++){
  const [x1,y1]=ring[i];
  const [x2,y2]=ring[(i+1)%ring.length];
  sum+=x1*y2-x2*y1;
 }
 return sum/2;
}

function pointInRing(x,y,ring){
 let inside=false;
 for(let i=0,j=ring.length-1;i<ring.length;j=i++){
  const [xi,yi]=ring[i];
  const [xj,yj]=ring[j];
  const intersect=((yi>y)!==(yj>y))&&(x<((xj-xi)*(y-yi))/((yj-yi)||1e-18)+xi);
  if(intersect)inside=!inside;
 }
 return inside;
}

function pointInPolygons(x,y,polygons){
 for(const poly of polygons){
  let inside=false;
  for(const ring of poly){
   if(pointInRing(x,y,ring))inside=!inside;
  }
  if(inside)return true;
 }
 return false;
}

function distToSegmentSq(p,a,b){
 let dx=b[0]-a[0],dy=b[1]-a[1];
 if(dx===0&&dy===0){
  dx=p[0]-a[0];dy=p[1]-a[1];
  return dx*dx+dy*dy;
 }
 const t=Math.max(0,Math.min(1,((p[0]-a[0])*dx+(p[1]-a[1])*dy)/(dx*dx+dy*dy)));
 const px=a[0]+t*dx,py=a[1]+t*dy;
 const ex=p[0]-px,ey=p[1]-py;
 return ex*ex+ey*ey;
}

function dpOpen(pts,epsSq,start,end,keep){
 let maxD=0,idx=-1;
 for(let i=start+1;i<end;i++){
  const d=distToSegmentSq(pts[i],pts[start],pts[end]);
  if(d>maxD){maxD=d;idx=i;}
 }
 if(maxD>epsSq&&idx>=0){
  keep[idx]=1;
  dpOpen(pts,epsSq,start,idx,keep);
  dpOpen(pts,epsSq,idx,end,keep);
 }
}

function simplifyClosedRing(ring,epsilon){
 if(ring.length<3)return ring;
 const pts=ring.slice();
 const first=pts[0],last=pts[pts.length-1];
 if(Math.abs(first[0]-last[0])<1e-9&&Math.abs(first[1]-last[1])<1e-9)pts.pop();
 if(pts.length<=3)return pts;

 // Split closed ring at farthest vertex from index 0 to preserve seam geometry.
 let farIdx=0,farDist=-1;
 for(let i=1;i<pts.length;i++){
  const dx=pts[i][0]-pts[0][0],dy=pts[i][1]-pts[0][1];
  const d=dx*dx+dy*dy;
  if(d>farDist){farDist=d;farIdx=i;}
 }
 const epsSq=epsilon*epsilon;
 const keep=new Uint8Array(pts.length);
 keep[0]=1;
 keep[farIdx]=1;
 if(farIdx>1)dpOpen(pts,epsSq,0,farIdx,keep);
 const rotated=[...pts.slice(farIdx),pts[0]];
 const keep2=new Uint8Array(rotated.length);
 keep2[0]=1;
 keep2[rotated.length-1]=1;
 if(rotated.length>2)dpOpen(rotated,epsSq,0,rotated.length-1,keep2);

 const out=[];
 for(let i=0;i<=farIdx;i++)if(keep[i])out.push(pts[i]);
 for(let i=1;i<rotated.length-1;i++)if(keep2[i])out.push(rotated[i]);
 return out.length>=3?out:pts;
}

function fmtNum(v){
 const r=Math.round(v*10)/10;
 return Object.is(r,-0)?'0':String(r);
}

function ringsToSvgPath(rings){
 return rings
  .filter(r=>r.length>=3)
  .map(r=>'M'+r.map(([x,y])=>`${fmtNum(x)},${fmtNum(y)}`).join('L')+'Z')
  .join('');
}

class BigTiffReader{
 constructor(filePath){
  this.fd=fs.openSync(filePath,'r');
  this.tileCache=new Map();
  this.maxCache=1200;

  const hdr=Buffer.alloc(16);
  fs.readSync(this.fd,hdr,0,16,0);
  if(hdr.readUInt16LE(0)!==0x4949||hdr.readUInt16LE(2)!==43){
   throw Error('Chỉ hỗ trợ file BigTIFF little-endian.');
  }
  const ifdOff=Number(hdr.readBigUInt64LE(8));
  const cntBuf=Buffer.alloc(8);
  fs.readSync(this.fd,cntBuf,0,8,ifdOff);
  const cnt=Number(cntBuf.readBigUInt64LE(0));
  const entries=Buffer.alloc(cnt*20);
  fs.readSync(this.fd,entries,0,cnt*20,ifdOff+8);

  const rawTags=new Map();
  for(let i=0;i<cnt;i++){
   const off=i*20;
   const tag=entries.readUInt16LE(off);
   const type=entries.readUInt16LE(off+2);
   const count=Number(entries.readBigUInt64LE(off+4));
   const valBytes=entries.subarray(off+12,off+20);
   rawTags.set(tag,{type,count,valBytes});
  }

  this.W=this.readScalar(rawTags.get(256));
  this.H=this.readScalar(rawTags.get(257));
  this.compression=this.readScalar(rawTags.get(259));
  this.predictor=rawTags.has(317)?this.readScalar(rawTags.get(317)):1;
  this.TW=this.readScalar(rawTags.get(322));
  this.TH=this.readScalar(rawTags.get(323));
  this.tilesX=Math.ceil(this.W/this.TW);
  this.tilesY=Math.ceil(this.H/this.TH);

  const scaleArr=this.readNumbers(rawTags.get(33550));
  const tieArr=this.readNumbers(rawTags.get(33922));
  this.scaleX=scaleArr[0];
  this.scaleY=scaleArr[1];
  this.x0=tieArr[3];
  this.y0=tieArr[4];

  this.tileOffsets=this.readTagBuffer(rawTags.get(324));
  this.tileByteCounts=this.readTagBuffer(rawTags.get(325));
 }

 typeSize(type){
  switch(type){
   case 1:case 2:return 1;
   case 3:return 2;
   case 4:case 11:return 4;
   case 12:case 16:case 17:return 8;
   default:throw Error(`Unsupported TIFF tag type ${type}`);
  }
 }

 readValueAt(buf,offset,type){
  switch(type){
   case 1:return buf.readUInt8(offset);
   case 3:return buf.readUInt16LE(offset);
   case 4:return buf.readUInt32LE(offset);
   case 12:return buf.readDoubleLE(offset);
   case 16:return Number(buf.readBigUInt64LE(offset));
   default:throw Error(`Unsupported TIFF value type ${type}`);
  }
 }

 readScalar(entry){
  if(!entry)throw Error('Thiếu thẻ TIFF bắt buộc.');
  return this.readValueAt(entry.valBytes,0,entry.type);
 }

 readTagBuffer(entry){
  const itemSize=this.typeSize(entry.type);
  const total=entry.count*itemSize;
  if(total<=8)return {type:entry.type,itemSize,buf:Buffer.from(entry.valBytes.subarray(0,total))};
  const fileOff=Number(entry.valBytes.readBigUInt64LE(0));
  const buf=Buffer.alloc(total);
  fs.readSync(this.fd,buf,0,total,fileOff);
  return {type:entry.type,itemSize,buf};
 }

 readNumbers(entry){
  const {type,itemSize,buf}=this.readTagBuffer(entry);
  const out=[];
  for(let i=0;i<entry.count;i++)out.push(this.readValueAt(buf,i*itemSize,type));
  return out;
 }

 decodeTileLZW(comp){
  const maxOut=this.TW*this.TH;
  const out=new Uint8Array(maxOut);
  let outPos=0,bitPos=0,codeLen=9;
  const readCode=()=>{
   const bytePos=bitPos>>3,bitOff=bitPos&7;
   if(bytePos>=comp.length)return 257;
   let val=(comp[bytePos]<<16)|((comp[bytePos+1]||0)<<8)|(comp[bytePos+2]||0);
   val=(val>>(24-bitOff-codeLen))&((1<<codeLen)-1);
   bitPos+=codeLen;
   return val;
  };
  let table,nextCode,prev=-1;
  const reset=()=>{
   table=new Array(4096);
   for(let i=0;i<256;i++)table[i]=[i];
   nextCode=258;
   codeLen=9;
   prev=-1;
  };
  reset();
  while(outPos<maxOut){
   const code=readCode();
   if(code===257)break;
   if(code===256){reset();continue;}
   let entry;
   if(code<nextCode&&table[code])entry=table[code];
   else if(code===nextCode&&prev>=0)entry=[...table[prev],table[prev][0]];
   else throw Error(`LZW code không hợp lệ: ${code}`);
   for(let i=0;i<entry.length&&outPos<maxOut;i++)out[outPos++]=entry[i];
   if(prev>=0&&nextCode<4096){
    table[nextCode++]=[...table[prev],entry[0]];
    if(nextCode===511)codeLen=10;
    else if(nextCode===1023)codeLen=11;
    else if(nextCode===2047)codeLen=12;
   }
   prev=code;
  }
  if(this.predictor===2){
   for(let r=0;r<this.TH;r++){
    const rowStart=r*this.TW;
    for(let c=1;c<this.TW;c++)out[rowStart+c]=(out[rowStart+c]+out[rowStart+c-1])&255;
   }
  }
  return out;
 }

 getTile(tx,ty){
  const ti=ty*this.tilesX+tx;
  if(this.tileCache.has(ti))return this.tileCache.get(ti);
  const off=this.readValueAt(this.tileOffsets.buf,ti*this.tileOffsets.itemSize,this.tileOffsets.type);
  const len=this.readValueAt(this.tileByteCounts.buf,ti*this.tileByteCounts.itemSize,this.tileByteCounts.type);
  let tile;
  if(!off||!len){
   tile=new Uint8Array(this.TW*this.TH);
  }else{
   const comp=Buffer.alloc(len);
   fs.readSync(this.fd,comp,0,len,off);
   if(this.compression===5)tile=this.decodeTileLZW(comp);
   else if(this.compression===1)tile=new Uint8Array(comp);
   else throw Error(`Chưa hỗ trợ kiểu nén TIFF ${this.compression}`);
  }
  if(this.tileCache.size>=this.maxCache){
   const oldest=this.tileCache.keys().next().value;
   this.tileCache.delete(oldest);
  }
  this.tileCache.set(ti,tile);
  return tile;
 }

 close(){fs.closeSync(this.fd);}
}

function traceMarchingSquares(grid,pw,ph,threshold){
 const adj=new Map();
 const link=(k1,p1,k2,p2)=>{
  if(k1===k2)return;
  if(!adj.has(k1))adj.set(k1,[]);
  if(!adj.has(k2))adj.set(k2,[]);
  adj.get(k1).push({next:k2,pt:p1});
  adj.get(k2).push({next:k1,pt:p2});
 };
 const interp=(va,vb)=>{
  const diff=vb-va;
  if(Math.abs(diff)<1e-12)return 0.5;
  return Math.max(0.001,Math.min(0.999,(threshold-va)/diff));
 };

 for(let y=0;y<ph-1;y++){
  for(let x=0;x<pw-1;x++){
   const v0=grid[y*pw+x];
   const v1=grid[y*pw+x+1];
   const v2=grid[(y+1)*pw+x+1];
   const v3=grid[(y+1)*pw+x];
   const code=(v0>=threshold?8:0)|(v1>=threshold?4:0)|(v2>=threshold?2:0)|(v3>=threshold?1:0);
   if(code===0||code===15)continue;

   const ptFor=edge=>{
    switch(edge){
     case 0:return {key:`H_${x}_${y}`,pt:[x+interp(v0,v1),y]};
     case 1:return {key:`V_${x+1}_${y}`,pt:[x+1,y+interp(v1,v2)]};
     case 2:return {key:`H_${x}_${y+1}`,pt:[x+interp(v3,v2),y+1]};
     case 3:return {key:`V_${x}_${y}`,pt:[x,y+interp(v0,v3)]};
    }
   };

   let pairs;
   switch(code){
    case 1:case 14:pairs=[[3,2]];break;
    case 2:case 13:pairs=[[2,1]];break;
    case 3:case 12:pairs=[[3,1]];break;
    case 4:case 11:pairs=[[0,1]];break;
    case 6:case 9:pairs=[[0,2]];break;
    case 7:case 8:pairs=[[3,0]];break;
    case 5:{
     const center=(v0+v1+v2+v3)/4;
     pairs=center>=threshold?[[3,0],[2,1]]:[[3,2],[0,1]];
     break;
    }
    case 10:{
     const center=(v0+v1+v2+v3)/4;
     pairs=center>=threshold?[[0,1],[3,2]]:[[3,0],[2,1]];
     break;
    }
   }
   for(const [eA,eB] of pairs){
    const a=ptFor(eA),b=ptFor(eB);
    link(a.key,a.pt,b.key,b.pt);
   }
  }
 }

 const visited=new Set();
 const loops=[];
 for(const startKey of adj.keys()){
  if(visited.has(startKey))continue;
  const loop=[];
  let curr=startKey,prev=null;
  while(curr&&!visited.has(curr)){
   visited.add(curr);
   const edges=adj.get(curr)||[];
   const nextEdge=edges.find(e=>e.next!==prev)||edges[0];
   if(!nextEdge)break;
   loop.push(nextEdge.pt);
   prev=curr;
   curr=nextEdge.next;
   if(curr===startKey)break;
  }
  if(loop.length>=3)loops.push(loop);
 }
 return loops;
}

function buildProvinceEntry(provRow,feature,reader){
 const geom=feature.geometry;
 const rawPolys=geom.type==='Polygon'?[geom.coordinates]:geom.coordinates;
 const polyAreas=rawPolys.map(p=>Math.abs(ringSignedArea(p[0])));
 const maxArea=Math.max(...polyAreas);
 const keptPolys=rawPolys.filter((_,i)=>polyAreas[i]>=0.005*maxArea);

 let minLon=Infinity,maxLon=-Infinity,minLat=Infinity,maxLat=-Infinity;
 for(const poly of keptPolys){
  for(const [lon,lat] of poly[0]){
   if(lon<minLon)minLon=lon;
   if(lon>maxLon)maxLon=lon;
   if(lat<minLat)minLat=lat;
   if(lat>maxLat)maxLat=lat;
  }
 }

 const midLat=(minLat+maxLat)/2;
 const cosLat=Math.cos((midLat*Math.PI)/180);
 const geoW=Math.max(1e-6,(maxLon-minLon)*cosLat);
 const geoH=Math.max(1e-6,maxLat-minLat);
 const scale=Math.min((VIEWBOX_W-2*PAD)/geoW,(VIEWBOX_H-2*PAD)/geoH);
 const drawW=geoW*scale,drawH=geoH*scale;
 const offX=(VIEWBOX_W-drawW)/2,offY=(VIEWBOX_H-drawH)/2;

 const project=(lon,lat)=>[
  offX+(lon-minLon)*cosLat*scale,
  offY+(maxLat-lat)*scale
 ];

 const boundaryRings=[];
 for(const poly of keptPolys){
  for(const ring of poly){
   const svgRing=ring.map(([lon,lat])=>project(lon,lat));
   const simplified=simplifyClosedRing(svgRing,0.65);
   if(simplified.length>=3)boundaryRings.push(simplified);
  }
 }
 const boundary=ringsToSvgPath(boundaryRings);

 // Build ~500m grid across kept bounding box, clamped to 70..140 cells on longest axis.
 const spanLon=maxLon-minLon,spanLat=maxLat-minLat;
 let step=0.0045;
 const maxDim=Math.max(spanLon/step,spanLat/step);
 if(maxDim<70)step=Math.max(spanLon,spanLat)/70;
 else if(maxDim>140)step=Math.max(spanLon,spanLat)/140;

 const gw=Math.max(1,Math.ceil(spanLon/step));
 const gh=Math.max(1,Math.ceil(spanLat/step));
 const riceCounts=new Uint32Array(gw*gh);
 const totalCounts=new Uint32Array(gw*gh);

 const pxMin=Math.max(0,Math.floor((minLon-reader.x0)/reader.scaleX));
 const pxMax=Math.min(reader.W-1,Math.ceil((minLon+gw*step-reader.x0)/reader.scaleX));
 const pyMin=Math.max(0,Math.floor((reader.y0-maxLat)/reader.scaleY));
 const pyMax=Math.min(reader.H-1,Math.ceil((reader.y0-(maxLat-gh*step))/reader.scaleY));

 const txMin=Math.max(0,Math.floor(pxMin/reader.TW));
 const txMax=Math.min(reader.tilesX-1,Math.floor(pxMax/reader.TW));
 const tyMin=Math.max(0,Math.floor(pyMin/reader.TH));
 const tyMax=Math.min(reader.tilesY-1,Math.floor(pyMax/reader.TH));

 for(let ty=tyMin;ty<=tyMax;ty++){
  const rowStart=Math.max(pyMin,ty*reader.TH);
  const rowEnd=Math.min(pyMax,(ty+1)*reader.TH-1);
  for(let tx=txMin;tx<=txMax;tx++){
   const colStart=Math.max(pxMin,tx*reader.TW);
   const colEnd=Math.min(pxMax,(tx+1)*reader.TW-1);
   const tile=reader.getTile(tx,ty);
   for(let py=rowStart;py<=rowEnd;py++){
    const pLat=reader.y0-(py+0.5)*reader.scaleY;
    const gy=Math.floor((maxLat-pLat)/step);
    if(gy<0||gy>=gh)continue;
    const localRow=(py-ty*reader.TH)*reader.TW;
    const gyOff=gy*gw;
    for(let px=colStart;px<=colEnd;px++){
     const pLon=reader.x0+(px+0.5)*reader.scaleX;
     const gx=Math.floor((pLon-minLon)/step);
     if(gx<0||gx>=gw)continue;
     const idx=gyOff+gx;
     totalCounts[idx]++;
     if(tile[localRow+(px-tx*reader.TW)]===1)riceCounts[idx]++;
    }
   }
  }
 }

 const inside=new Uint8Array(gw*gh);
 let insideCells=0,riceCells=0;
 for(let gy=0;gy<gh;gy++){
  const cLat=maxLat-(gy+0.5)*step;
  for(let gx=0;gx<gw;gx++){
   const cLon=minLon+(gx+0.5)*step;
   const idx=gy*gw+gx;
   if(pointInPolygons(cLon,cLat,keptPolys)){
    inside[idx]=1;
    insideCells++;
    const frac=totalCounts[idx]>0?riceCounts[idx]/totalCounts[idx]:0;
    if(frac>=RICE_THRESHOLD)riceCells++;
   }
  }
 }
 const ricePct=insideCells>0?Math.round((riceCells/insideCells)*1000)/10:0;

 // Pad by 1 empty ring on all 4 sides so every contour closes cleanly; keep 1-cell border halo for sharp clipPath trimming.
 const pw=gw+2,ph=gh+2;
 const grid=new Float32Array(pw*ph);
 for(let gy=0;gy<gh;gy++){
  for(let gx=0;gx<gw;gx++){
   const idx=gy*gw+gx;
   let near=inside[idx]===1;
   if(!near){
    for(let dy=-1;dy<=1&&!near;dy++){
     for(let dx=-1;dx<=1;dx++){
      const nx=gx+dx,ny=gy+dy;
      if(nx>=0&&nx<gw&&ny>=0&&ny<gh&&inside[ny*gw+nx]===1){near=true;break;}
     }
    }
   }
   if(near&&totalCounts[idx]>0){
    grid[(gy+1)*pw+(gx+1)]=riceCounts[idx]/totalCounts[idx];
   }
  }
 }

 const rawLoops=traceMarchingSquares(grid,pw,ph,RICE_THRESHOLD);
 const riceRings=[];
 for(const loop of rawLoops){
  const svgLoop=loop.map(([gxFloat,gyFloat])=>{
   const lon=minLon+(gxFloat-0.5)*step;
   const lat=maxLat-(gyFloat-0.5)*step;
   return project(lon,lat);
  });
  const simplified=simplifyClosedRing(svgLoop,0.45);
  if(simplified.length>=3&&Math.abs(ringSignedArea(simplified))>=1.0){
   riceRings.push(simplified);
  }
 }
 const rice=ringsToSvgPath(riceRings);

 const round6=v=>Math.round(v*1e6)/1e6;
 return {
  code:String(provRow.adm1_code),
  entry:{
   name:provRow.tinh_thanh,
   rice_pct:ricePct,
   bbox:[round6(minLon),round6(maxLon),round6(minLat),round6(maxLat)],
   boundary,
   rice
  }
 };
}

function main(){
 const geojsonPath=process.argv[2]||DEFAULT_GEOJSON;
 if(!fs.existsSync(geojsonPath))throw Error(`Không tìm thấy GeoJSON: ${geojsonPath}`);
 const provRows=parseProvinceCSV(PROVINCES_CSV);
 const geo=JSON.parse(fs.readFileSync(geojsonPath,'utf8'));

 const byNorm=new Map();
 for(const f of geo.features||[]){
  const rawName=f.properties?.shapeName||f.properties?.ADM1_NAME||f.properties?.name;
  if(rawName)byNorm.set(normalizeName(rawName),f);
 }

 const reader=new BigTiffReader(RICE_TIF);
 const provinces={};
 let matched=0;
 try{
  for(const row of provRows){
   const feature=byNorm.get(normalizeName(row.tinh_thanh))||byNorm.get(normalizeName(row.gaul_name));
   if(!feature)throw Error(`Không khớp được tỉnh "${row.tinh_thanh}" (${row.gaul_name}) trong GeoJSON.`);
   matched++;
   const {code,entry}=buildProvinceEntry(row,feature,reader);
   if(!entry.boundary||!entry.rice||entry.rice_pct<=0){
    throw Error(`Dữ liệu hình học hoặc mặt nạ vùng lúa rỗng cho tỉnh ${row.tinh_thanh}.`);
   }
   provinces[code]=entry;
  }
 }finally{
  reader.close();
 }

 if(matched!==13)throw Error(`Cần đủ 13 tỉnh ĐBSCL, hiện khớp ${matched}.`);

 const output={
  meta:{
   viewBox:`0 0 ${VIEWBOX_W} ${VIEWBOX_H}`,
   pad:PAD,
   boundary_source:'geoBoundaries VNM ADM1 (13 tỉnh ĐBSCL)',
   rice_mask_source:'rice_spatial_distribution.tif (2020, lưới ~500m, ngưỡng ≥60%)'
  },
  provinces
 };
 fs.writeFileSync(OUT_JSON,JSON.stringify(output),'utf8');
 const stat=fs.statSync(OUT_JSON);
 console.log(`Generated ${OUT_JSON} (${(stat.size/1024).toFixed(1)} KB) for ${matched} provinces:`);
 for(const code of Object.keys(provinces)){
  const p=provinces[code];
  console.log(`  ${code.padEnd(5)} ${p.name.padEnd(12)} rice=${String(p.rice_pct).padStart(5)}%  boundary=${p.boundary.length}ch  rice=${p.rice.length}ch`);
 }
}

main();
