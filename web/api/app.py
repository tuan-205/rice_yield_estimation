from datetime import datetime
from zoneinfo import ZoneInfo
from functools import lru_cache
import json,os,time,threading,logging
from fastapi import FastAPI,HTTPException,Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pathlib import Path
from pydantic import BaseModel,Field
from typing import Literal
from .gee_provider import DEFAULT_GCD_ASSET_ROOT,GEEProvider,PROVINCE_CODES,require_complete
app=FastAPI(title='Lúa Lab · GEE data API',version='1.0.0')
origins=[o.strip().rstrip('/') for o in os.getenv('WEB_ALLOWED_ORIGINS','http://localhost:8080,http://127.0.0.1:8080').split(',') if o.strip()]
app.add_middleware(CORSMiddleware,allow_origins=origins,allow_methods=['GET','POST'],allow_headers=['Content-Type'])
@app.middleware('http')
async def add_cache_control(request:Request,call_next):
    response=await call_next(request)
    if request.method in ('GET','HEAD') and (request.url.path=='/' or request.url.path.endswith(('.html','.js','.css','.json'))):
        response.headers.setdefault('Cache-Control','no-cache')
    return response
class SeasonRequest(BaseModel):
    adm1_code:int
    year:int=Field(ge=2000,le=2100)
    season:Literal['dong_xuan','he_thu-thu_dong']
@lru_cache(maxsize=1)
def provider():
    project=os.getenv('GEE_PROJECT_ID','').strip();asset=os.getenv('GEE_RICE_ASSET_ID','').strip()
    if not project or not asset:raise HTTPException(503,'Chưa cấu hình GEE_PROJECT_ID và GEE_RICE_ASSET_ID ở máy chủ.')
    gcd_root=os.getenv('GEE_GCD_ASSET_ROOT',DEFAULT_GCD_ASSET_ROOT).strip() or DEFAULT_GCD_ASSET_ROOT
    return GEEProvider(project,asset,gcd_root)
@app.get('/health')
def health():
    return {'service':'lua-lab-gee-api','gee_configured':bool(os.getenv('GEE_PROJECT_ID') and os.getenv('GEE_RICE_ASSET_ID')),
            'authentication_verified':False,'note':'Actual source permissions are verified only on a successful data request.'}
_cache={};_lock=threading.Lock()
@app.post('/v1/monthly')
def monthly(request:SeasonRequest):
    if request.adm1_code not in PROVINCE_CODES:raise HTTPException(422,'Mô hình chỉ hỗ trợ 13 tỉnh theo ranh giới dữ liệu huấn luyện.')
    try:require_complete(request.year,request.season,datetime.now(ZoneInfo('Asia/Ho_Chi_Minh')).date())
    except ValueError as e:raise HTTPException(422,str(e))
    source=provider();key=(request.adm1_code,request.year,request.season)
    with _lock:
        hit=_cache.get(key)
        if hit and time.monotonic()-hit[0]<86400:return hit[1]
        try:rows=source.monthly(*key)
        except Exception:
            logging.exception('GEE feature extraction failed')
            raise HTTPException(502,'Không đọc được GEE. Kiểm tra ADC, project đăng ký Earth Engine, quyền asset và hạn mức tính toán ở backend.')
        response={'rows':rows,'provenance':{'source':'Google Earth Engine','project_id':source.project_id,'rice_asset_id':source.rice_asset_id,
                  'vci_baseline':'2000-2015','rice_mask_year':2020,'vi_scale_m':500,
                  'retrieved_at':datetime.now(ZoneInfo('Asia/Ho_Chi_Minh')).isoformat()}}
        if len(_cache)>=128:_cache.clear()
        _cache[key]=(time.monotonic(),response)
        return response

_mask_cache={};_mask_lock=threading.Lock()
SEASONAL_MASK_CACHE=Path(__file__).resolve().parents[1]/'dist'/'data'/'seasonal_masks_2020.json'

@lru_cache(maxsize=1)
def _load_province_maps_data():
    path=Path(__file__).resolve().parents[1]/'dist'/'data'/'province_maps.json'
    return json.loads(path.read_text(encoding='utf-8'))

@app.get('/v1/rice-mask')
def rice_mask(adm1_code:int,season:Literal['dong_xuan','he_thu-thu_dong']):
    if adm1_code not in PROVINCE_CODES:
        raise HTTPException(422,'Mô hình chỉ hỗ trợ 13 tỉnh theo ranh giới dữ liệu huấn luyện.')
    maps_data=_load_province_maps_data()
    meta=maps_data.get('meta',{})
    prov=maps_data.get('provinces',{}).get(str(adm1_code))
    if not prov or not prov.get('bbox'):
        raise HTTPException(404,'Không tìm thấy thông tin ranh giới tỉnh.')
    parts=[int(x) for x in str(meta.get('viewBox','0 0 220 156')).split()]
    vw,vh=(parts[2],parts[3]) if len(parts)==4 else (220,156)
    pad=int(meta.get('pad',5))
    key=(adm1_code,season)
    disk_key=f'{adm1_code}_{season}'
    with _mask_lock:
        hit=_mask_cache.get(key)
        if hit:return hit
        if SEASONAL_MASK_CACHE.is_file():
            try:
                disk_data=json.loads(SEASONAL_MASK_CACHE.read_text(encoding='utf-8'))
                if disk_key in disk_data:
                    _mask_cache[key]=disk_data[disk_key]
                    return _mask_cache[key]
            except Exception:
                pass
        source=provider()
        try:
            result=source.seasonal_rice_mask(adm1_code,season,prov['bbox'],viewbox_w=vw,viewbox_h=vh,pad=pad)
        except Exception:
            logging.exception('GEE seasonal rice mask failed')
            raise HTTPException(502,'Không đọc được mặt nạ vùng lúa 2020 từ GEE.')
        _mask_cache[key]=result
        try:
            existing=json.loads(SEASONAL_MASK_CACHE.read_text(encoding='utf-8')) if SEASONAL_MASK_CACHE.is_file() else {}
            existing[disk_key]=result
            SEASONAL_MASK_CACHE.write_text(json.dumps(existing,ensure_ascii=False),encoding='utf-8')
        except OSError:
            pass
        return result

class PredictionRequest(BaseModel):
    rows:list[dict]=Field(min_length=1,max_length=1000)

@app.post('/v1/predict')
def predict(request:PredictionRequest):
    from .model_service import predict_rows
    try:
        return predict_rows(request.rows)
    except FileNotFoundError:
        raise HTTPException(503,'Chưa có mô hình đã lưu. Chạy notebook huấn luyện trước.')
    except (ValueError, TypeError) as error:
        raise HTTPException(422,str(error))

# Only serve built web assets. Credential files and backend source are never exposed.
app.mount("/", StaticFiles(directory=Path(__file__).resolve().parents[1] / "dist", html=True, check_dir=False), name="frontend")
