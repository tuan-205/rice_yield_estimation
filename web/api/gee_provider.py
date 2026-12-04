"""Monthly GEE features compatible with the existing notebook's source data.
No Earth Engine calls run at import. Credentials use Application Default Credentials.
"""
from __future__ import annotations
from datetime import date
from functools import lru_cache
import calendar, math, os
PROVINCE_CODES={3326,3330,3332,3339,3343,3356,3362,3377,3384,3386,3388,73933,73937}
DEFAULT_GCD_ASSET_ROOT='projects/du-lieu-ve-tinh-vietnam/assets/GCD'

def seasonal_2020_asset_ids(season:str,gcd_root:str=DEFAULT_GCD_ASSET_ROOT)->list[str]:
    root=gcd_root.rstrip('/')
    if season=='dong_xuan':
        return [f'{root}/Spring/Classified-Rice-VNM-Spring-2020-v1']
    if season=='he_thu-thu_dong':
        return [f'{root}/Winter/Classified-Rice-VNM-Winter-2020-v1',f'{root}/Autumn/Classified-Rice-VNM-Autumn-2020-v1']
    raise ValueError('Nhóm vụ không hợp lệ.')

def _ring_signed_area(ring):
    total=0.0
    n=len(ring)
    for i in range(n):
        x1,y1=ring[i]
        x2,y2=ring[(i+1)%n]
        total+=x1*y2-x2*y1
    return total/2.0

def _dist_to_segment_sq(p,a,b):
    dx=b[0]-a[0];dy=b[1]-a[1]
    if dx==0.0 and dy==0.0:
        ex=p[0]-a[0];ey=p[1]-a[1]
        return ex*ex+ey*ey
    t=max(0.0,min(1.0,((p[0]-a[0])*dx+(p[1]-a[1])*dy)/(dx*dx+dy*dy)))
    px=a[0]+t*dx;py=a[1]+t*dy
    ex=p[0]-px;ey=p[1]-py
    return ex*ex+ey*ey

def _dp_open(pts,eps_sq,start,end,keep):
    max_d=0.0;idx=-1
    for i in range(start+1,end):
        d=_dist_to_segment_sq(pts[i],pts[start],pts[end])
        if d>max_d:max_d=d;idx=i
    if max_d>eps_sq and idx>=0:
        keep[idx]=1
        _dp_open(pts,eps_sq,start,idx,keep)
        _dp_open(pts,eps_sq,idx,end,keep)

def _simplify_closed_ring(ring,epsilon):
    if len(ring)<=3:return ring
    pts=list(ring)
    far_idx=0;far_dist=-1.0
    for i in range(1,len(pts)):
        dx=pts[i][0]-pts[0][0];dy=pts[i][1]-pts[0][1]
        d=dx*dx+dy*dy
        if d>far_dist:far_dist=d;far_idx=i
    eps_sq=epsilon*epsilon
    keep=[0]*len(pts);keep[0]=1;keep[far_idx]=1
    if far_idx>1:_dp_open(pts,eps_sq,0,far_idx,keep)
    rotated=pts[far_idx:]+[pts[0]]
    keep2=[0]*len(rotated);keep2[0]=1;keep2[-1]=1
    if len(rotated)>2:_dp_open(rotated,eps_sq,0,len(rotated)-1,keep2)
    out=[pts[i] for i in range(far_idx+1) if keep[i]]+[rotated[i] for i in range(1,len(rotated)-1) if keep2[i]]
    return out if len(out)>=3 else pts

def _fmt_num(v):
    r=round(v,1)
    if r==0.0:return '0'
    return str(int(r)) if r.is_integer() else str(r)

def _marching_squares_to_svg(grid,bbox,origin_lon,origin_lat,step,threshold=0.6,viewbox_w=220,viewbox_h=156,pad=5):
    gh=len(grid)
    gw=len(grid[0]) if gh else 0
    if not gh or not gw:return ''
    pw=gw+2;ph=gh+2
    padded=[[0.0]*pw for _ in range(ph)]
    for y in range(gh):
        row=grid[y]
        dst=padded[y+1]
        for x in range(gw):
            v=row[x]
            dst[x+1]=float(v) if v is not None else 0.0

    adj={}
    def link(k1,p1,k2,p2):
        if k1==k2:return
        adj.setdefault(k1,[]).append((k2,p1))
        adj.setdefault(k2,[]).append((k1,p2))

    def interp(va,vb):
        diff=vb-va
        if abs(diff)<1e-12:return 0.5
        return max(0.001,min(0.999,(threshold-va)/diff))

    for y in range(ph-1):
        r0=padded[y];r1=padded[y+1]
        for x in range(pw-1):
            v0=r0[x];v1=r0[x+1];v2=r1[x+1];v3=r1[x]
            code=(8 if v0>=threshold else 0)|(4 if v1>=threshold else 0)|(2 if v2>=threshold else 0)|(1 if v3>=threshold else 0)
            if code==0 or code==15:continue
            def pt_for(edge):
                if edge==0:return (f'H_{x}_{y}',(x+interp(v0,v1),float(y)))
                if edge==1:return (f'V_{x+1}_{y}',(float(x+1),y+interp(v1,v2)))
                if edge==2:return (f'H_{x}_{y+1}',(x+interp(v3,v2),float(y+1)))
                return (f'V_{x}_{y}',(float(x),y+interp(v0,v3)))
            if code in (1,14):pairs=((3,2),)
            elif code in (2,13):pairs=((2,1),)
            elif code in (3,12):pairs=((3,1),)
            elif code in (4,11):pairs=((0,1),)
            elif code in (6,9):pairs=((0,2),)
            elif code in (7,8):pairs=((3,0),)
            elif code==5:
                center=(v0+v1+v2+v3)/4.0
                pairs=((3,0),(2,1)) if center>=threshold else ((3,2),(0,1))
            else:
                center=(v0+v1+v2+v3)/4.0
                pairs=((0,1),(3,2)) if center>=threshold else ((3,0),(2,1))
            for ea,eb in pairs:
                ka,pa=pt_for(ea);kb,pb=pt_for(eb)
                link(ka,pa,kb,pb)

    b_min_lon,b_max_lon,b_min_lat,b_max_lat=bbox
    mid_lat=(b_min_lat+b_max_lat)/2.0
    cos_lat=math.cos(math.radians(mid_lat))
    geo_w=max(1e-6,(b_max_lon-b_min_lon)*cos_lat)
    geo_h=max(1e-6,b_max_lat-b_min_lat)
    scale=min((viewbox_w-2*pad)/geo_w,(viewbox_h-2*pad)/geo_h)
    off_x=(viewbox_w-geo_w*scale)/2.0
    off_y=(viewbox_h-geo_h*scale)/2.0

    visited=set()
    parts=[]
    for start_key in adj:
        if start_key in visited:continue
        loop=[];curr=start_key;prev=None
        while curr and curr not in visited:
            visited.add(curr)
            edges=adj.get(curr,())
            next_edge=next((e for e in edges if e[0]!=prev),edges[0] if edges else None)
            if not next_edge:break
            loop.append(next_edge[1])
            prev=curr;curr=next_edge[0]
            if curr==start_key:break
        if len(loop)<3:continue
        svg_loop=[]
        for gx_f,gy_f in loop:
            lon=origin_lon+(gx_f-0.5)*step
            lat=origin_lat-(gy_f-0.5)*step
            svg_loop.append((off_x+(lon-b_min_lon)*cos_lat*scale,off_y+(b_max_lat-lat)*scale))
        simplified=_simplify_closed_ring(svg_loop,0.5)
        if len(simplified)>=3 and abs(_ring_signed_area(simplified))>=1.0:
            parts.append('M'+'L'.join(f'{_fmt_num(px)},{_fmt_num(py)}' for px,py in simplified)+'Z')
    return ''.join(parts)

def season_months(year:int,season:str):
    if season=='dong_xuan':return [(year-1,11),(year-1,12)]+[(year,m) for m in range(1,5)]
    if season=='he_thu-thu_dong':return [(year,m) for m in range(4,12)]
    raise ValueError('Nhóm vụ không hợp lệ.')

def require_complete(year:int,season:str,today:date):
    last_year,last_month=season_months(year,season)[-1]
    if today<=date(last_year,last_month,calendar.monthrange(last_year,last_month)[1]):
        raise ValueError('Cửa sổ vụ chưa kết thúc; không lấy dữ liệu nửa vụ để ước lượng cả vụ.')

class GEEProvider:
    def __init__(self,project_id:str,rice_asset_id:str,gcd_asset_root:str=DEFAULT_GCD_ASSET_ROOT):
        self.project_id=project_id;self.rice_asset_id=rice_asset_id;self.gcd_asset_root=gcd_asset_root.rstrip('/')
        self._initialized=False
    def _initialize(self):
        if self._initialized:return
        import ee,google.auth
        # File service-account credentials need explicit OAuth scopes; attached Cloud Run ADC uses its defaults.
        if os.getenv('GOOGLE_APPLICATION_CREDENTIALS'):
            credentials,_=google.auth.default(scopes=ee.oauth.SCOPES)
        else:
            credentials,_=google.auth.default()
        ee.Initialize(credentials=credentials,project=self.project_id)
        self._initialized=True
    def monthly(self,code:int,year:int,season:str):
        self._initialize()
        import ee
        region=ee.FeatureCollection('FAO/GAUL/2015/level1').filter(ee.Filter.eq('ADM0_NAME','Viet Nam')).filter(ee.Filter.eq('ADM1_CODE',code)).geometry()
        terra=ee.ImageCollection('MODIS/061/MOD13Q1').filterDate('2000-01-01',f'{year+1}-01-01')
        aqua=ee.ImageCollection('MODIS/061/MYD13Q1').filterDate('2000-01-01',f'{year+1}-01-01')
        projection=terra.first().select('NDVI').projection();target_projection=projection.atScale(500)
        all_provinces=ee.FeatureCollection('FAO/GAUL/2015/level1').filter(ee.Filter.eq('ADM0_NAME','Viet Nam')).filter(ee.Filter.inList('ADM1_CODE',sorted(PROVINCE_CODES)))
        rice=ee.Image(self.rice_asset_id).select(0).eq(1).unmask(0).clip(all_provinces.geometry().bounds().buffer(1000))
        mask=rice.reduceResolution(reducer=ee.Reducer.mean(),maxPixels=4096).reproject(crs=target_projection).gte(0.6).selfMask().rename('rice_mask')
        def preprocess(image):
            return image.select(['NDVI','EVI']).multiply(0.0001).toFloat().updateMask(image.select('SummaryQA').lte(1)).copyProperties(image,['system:time_start'])
        vegetation=terra.map(preprocess).merge(aqua.map(preprocess)).cast({'NDVI':'float','EVI':'float'},['NDVI','EVI'])
        empty=ee.Image.constant([0,0]).rename(['NDVI','EVI']).toFloat().updateMask(ee.Image.constant(0)).setDefaultProjection(projection)
        def trailing(start):
            images=ee.ImageCollection.fromImages([empty]).merge(vegetation.filterDate(start.advance(-2,'month'),start.advance(1,'month'))).cast({'NDVI':'float','EVI':'float'},['NDVI','EVI'])
            return images.mean().toFloat().rename(['NDVI','EVI']).setDefaultProjection(projection)
        era5=ee.ImageCollection('ECMWF/ERA5_LAND/DAILY_AGGR').select('temperature_2m')
        chirps=ee.ImageCollection('UCSB-CHG/CHIRPS/DAILY').select('precipitation')
        reducer=ee.Reducer.mean().combine(reducer2=ee.Reducer.count(),sharedInputs=True)
        features=[]
        for y,m in season_months(year,season):
            start=ee.Date.fromYMD(y,m,1);end=start.advance(1,'month');vi=trailing(start)
            historical=ee.ImageCollection.fromImages([trailing(ee.Date.fromYMD(h,m,1)).select('NDVI') for h in range(2000,2016)]).reduce(ee.Reducer.minMax())
            low=historical.select('NDVI_min');span=historical.select('NDVI_max').subtract(low)
            vci=vi.select('NDVI').subtract(low).divide(span.where(span.eq(0),1)).multiply(100).clamp(0,100).updateMask(span.gt(0.01)).rename('vci')
            image=ee.Image.cat([vi.select('NDVI').rename('ndvi_trailing3'),vi.select('EVI').rename('evi_trailing3'),vci]).updateMask(mask).setDefaultProjection(projection).addBands(mask)
            stats=image.reduceRegion(reducer=reducer,geometry=region,crs=target_projection,scale=500,maxPixels=1000000000,tileScale=8)
            temp=era5.filterDate(start,end);rain=chirps.filterDate(start,end)
            t=temp.mean().subtract(273.15).rename('temperature_c').reduceRegion(reducer=ee.Reducer.mean(),geometry=region,scale=11132,maxPixels=1000000000).get('temperature_c')
            r=rain.sum().rename('rainfall_mm').reduceRegion(reducer=ee.Reducer.mean(),geometry=region,scale=5566,maxPixels=1000000000).get('rainfall_mm')
            props={'adm1_code':code,'month':f'{y}-{m:02d}','temperature_c':t,'rainfall_mm':r,'era5_days':temp.size(),'chirps_days':rain.size(),
                   'ndvi_trailing3':stats.get('ndvi_trailing3_mean'),'evi_trailing3':stats.get('evi_trailing3_mean'),'vci':stats.get('vci_mean'),
                   'mask_pixels':stats.get('rice_mask_count'),'ndvi_valid_pixels':stats.get('ndvi_trailing3_count'),'evi_valid_pixels':stats.get('evi_trailing3_count'),'vci_valid_pixels':stats.get('vci_count')}
            features.append(ee.Feature(None,props))
        result=ee.FeatureCollection(features).getInfo()
        rows=[]
        for feature in result['features']:
            row=feature['properties'];mask_pixels=row.get('mask_pixels') or 0
            complete_vi=all(row.get(k) is not None for k in ['ndvi_trailing3','evi_trailing3','vci'])
            if mask_pixels>0 and complete_vi:
                coverage=round(100*min(row.get(k) or 0 for k in ['ndvi_valid_pixels','evi_valid_pixels','vci_valid_pixels'])/mask_pixels,4)
                row['coverage_pct']=coverage;row['quality_flag']='ok_80pct' if coverage>=80 else 'review_below_80pct'
            else:row['coverage_pct']=None;row['quality_flag']='no_vi' if not complete_vi else 'partial_vi'
            rows.append(row)
        return rows

    def seasonal_rice_mask(self,code:int,season:str,bbox:list[float],viewbox_w:int=220,viewbox_h:int=156,pad:int=5)->dict:
        self._initialize()
        import ee
        ids=seasonal_2020_asset_ids(season,self.gcd_asset_root)
        first=ee.Image(ids[0]).select(0)
        binary=first.eq(1).unmask(0,False)
        if len(ids)==2:
            other=ee.Image(ids[1]).select(0).eq(1).unmask(0,False).reproject(crs=first.projection())
            binary=binary.Or(other)
        min_lon,max_lon,min_lat,max_lat=bbox
        span_lon=max(1e-6,max_lon-min_lon);span_lat=max(1e-6,max_lat-min_lat)
        step=0.006
        max_dim=max(span_lon/step,span_lat/step)
        if max_dim<65:step=max(span_lon,span_lat)/65.0
        elif max_dim>110:step=max(span_lon,span_lat)/110.0
        gw=max(1,math.ceil(span_lon/step));gh=max(1,math.ceil(span_lat/step))
        crs_transform=[step,0,min_lon,0,-step,max_lat]
        rect_geom=ee.Geometry.Rectangle([min_lon,max_lat-gh*step,min_lon+gw*step,max_lat],None,False)
        frac_img=(binary.clip(rect_geom.buffer(1000)).setDefaultProjection(first.projection())
                  .reduceResolution(reducer=ee.Reducer.mean(),maxPixels=4096)
                  .reproject(crs='EPSG:4326',crsTransform=crs_transform).rename('frac'))
        province_geom=(ee.FeatureCollection('FAO/GAUL/2015/level1')
                       .filter(ee.Filter.eq('ADM0_NAME','Viet Nam'))
                       .filter(ee.Filter.eq('ADM1_CODE',code)).geometry())
        info=ee.Dictionary({
            'grid':frac_img.sampleRectangle(region=rect_geom,defaultValue=0).get('frac'),
            'pct':frac_img.gte(0.6).reduceRegion(reducer=ee.Reducer.mean(),geometry=province_geom,
                                                 crs='EPSG:4326',crsTransform=crs_transform,maxPixels=10000000).get('frac'),
        }).getInfo()
        grid=info.get('grid') or []
        pct=info.get('pct') or 0.0
        svg_path=_marching_squares_to_svg(grid,bbox,min_lon,max_lat,step,threshold=0.6,viewbox_w=viewbox_w,viewbox_h=viewbox_h,pad=pad)
        return {'adm1_code':code,'season':season,'year':2020,'rice_pct':round(float(pct)*100.0,1),'rice':svg_path,'assets':ids}
