"""오르멍 오름 데이터 만들기
사용법: python tools/build_oreum_data.py <공공데이터 폴더>
폴더 안에 아래 6개 파일을 넣어 두세요 (파일 이름의 일부로 찾아요).
  - 제주특별자치도_오름현황_*.csv          (기준 목록, cp949)
  - 제주특별자치도_제주오름요약설명_*.csv   (좌표·설명)
  - 제주특별자치도 서귀포시_이용가능오름현황_*.csv (좌표·주차장·화장실, cp949)
  - 제주특별자치도_제주시_등산로폐쇄구간지정현황_*.csv
  - *탐방로*오름현황*.xlsx
  - *1단체*1오름*.xlsx
결과: assets/data/oreums.js
필요한 것: pip install pandas openpyxl
"""
import pandas as pd, re, json, sys, glob, os, unicodedata
SRC = sys.argv[1] if len(sys.argv) > 1 else '.'
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'assets', 'data', 'oreums.js')
def pick(*words):
    for f in glob.glob(os.path.join(SRC, '*')):
        name = unicodedata.normalize('NFC', os.path.basename(f))
        if all(w in name for w in words): return f
    sys.exit('파일을 찾지 못했어요: ' + ' + '.join(words))
F = dict(status=pick('오름현황', '.csv'), desc=pick('요약설명'), sgp=pick('이용가능오름'), closed=pick('등산로폐쇄'),
         trail=pick('탐방로', '.xlsx'), group=pick('1오름', '.xlsx'))
F['status'] = next(f for f in glob.glob(os.path.join(SRC, '*.csv')) if '오름현황' in unicodedata.normalize('NFC', os.path.basename(f)) and '이용가능' not in unicodedata.normalize('NFC', os.path.basename(f)))
def key(n):
    n=str(n).strip()
    base=re.sub(r'\(.*?\)','',n).replace(' ','')
    if base.endswith('오름') and len(base)>=4: base=base[:-2]
    return base
def paren(n):
    m=re.search(r'\((.*?)\)',str(n)); return m.group(1).replace(' ','') if m else ''
def villages(s):
    s=str(s); return [w for w in re.findall(r'[가-힣0-9]+(?:리|동)',s) if not w.endswith('특별자치도')]
def vmatch(a_list,b_list):
    return any(a[:2]==b[:2] for a in a_list for b in b_list)

st=pd.read_csv(F['status'],encoding='cp949')
M=[]
for _,r in st.iterrows():
    M.append(dict(no=int(r['연번']),name=r['오름명'].strip(),key=key(r['오름명']),alt=key(paren(r['오름명'])) if paren(r['오름명']) else '',
      city=r['행정시'],address=r['소재지'],vill=villages(r['소재지'])+([paren(r['오름명'])] if paren(r['오름명']) else []),
      rel=float(r['비고']),elev=float(r['표고']),area=int(r['면적']),shape=r['형태'],date=r['데이터기준일자']))
log=[]
def find(name,loc,src):
    k=key(name); p=paren(name)
    c=[m for m in M if m['key']==k or (m['alt'] and m['alt']==k) or (p and m['key']==key(p))]
    v=villages(loc)+([p] if p else [])
    if len(c)>1:
        c2=[m for m in c if vmatch(v,m['vill'])]
        if len(c2)==1: return c2[0]
        log.append(f'[{src}] 여러 후보: {name} {loc} -> {[m["name"]+" "+",".join(m["vill"]) for m in c]}'); return None
    if len(c)==1:
        if v and not vmatch(v,c[0]['vill']): log.append(f'[{src}] 마을 불일치(채택): {name} {loc} -> {c[0]["name"]} {c[0]["address"]}')
        return c[0]
    log.append(f'[{src}] 못 찾음: {name} {loc}'); return None

MANUAL={'노꼬메오름':'노꼬메큰오름','족은노꼬메':'노꼬메족은오름'}
# 출처 이름 → 오름현황 연번 (이름이 달라 자동으로 못 맞춘 것)
ALIAS={'일출봉':230,'돛오름':116,'돗오름':116,'무악(개오름)':142,'이승이':312,'운지오름':293,'큰걸세':27,'족은걸세':28,
 '걸서악(동걸세)':27,'걸서악(서걸세)':28,'큰물메(대왕수봉)':100,'뒤꾸부니':366,'남송악(남소로기)':61,'제지오름(절오름)':327,
 '영천오름':281,'하논-보로미':363,'베릿내오름':174,'바리메':159,'정월악':325,'거슨새미오름':23,'작은돌이미':332,
 '까끄래기오름':57,'부대오름':183,'붉은오름(신양)':190,'절물오름(큰대나)':322,'수산봉(애월)':145,'가세봉':7}
SKIP={('등산로','거문오름')}  # 연동 거문오름은 선흘리 거문오름과 다른 오름
BYNO={m['no']:m for m in M}
def find2(name,loc,src):
    if (src,name) in SKIP: return None
    if name in ALIAS: return BYNO[ALIAS[name]]
    if name=='논오름' and '상창' in str(loc): return BYNO[75]
    if name.startswith('말미오름'): return next(m for m in M if m['name']=='두산봉')
    n=MANUAL.get(name,name); return find(n,loc,src)

# 요약설명 (좌표, 설명, 영문id)
ds=pd.read_csv(F['desc'])
for _,r in ds.iterrows():
    m=find2(r['오름명'],r['위치'],'요약설명')
    if m: m.update(lat=float(r['위도']),lng=float(r['경도']),desc=r['설명'],slug=r['오름영문명'],coordSrc='요약설명')
# 서귀포 이용가능 (좌표, 주차장, 화장실)
sg=pd.read_csv(F['sgp'],encoding='cp949')
for _,r in sg.iterrows():
    m=find2(r['오름명'],r['소재지'],'서귀포')
    if m:
        m.update(parking=r['주차장']=='Y',toilet=r['화장실']=='Y',sgpUsable=True)
        if 'lat' not in m: m.update(lat=float(r['위도']),lng=float(r['경도']),coordSrc='서귀포시')
# 탐방로
tr=pd.read_excel(F['trail'],header=None,skiprows=3)
note=str(tr.iloc[-1,0])
for _,r in tr.iterrows():
    if not isinstance(r[1],str) or pd.isna(r[0]) or not str(r[0]).isdigit(): continue
    m=find2(r[1],f'{r[3]} {r[4]}','탐방로')
    if m: m['trail']=True
# 등산로 개방(제주시)
cl=pd.read_csv(F['closed'])
for _,r in cl.iterrows():
    for part in str(r['산명(권역명)']).split('+'):
        if part=='국유림일대': continue
        m=find2(part,r['위치'],'등산로')
        if m: m.setdefault('routes',[]).append(dict(no=int(r['등산로 노선번호']),section=r['등산로 구간'],open=r['개방여부'],note='' if pd.isna(r['비고']) else r['비고'],date=r['데이터기준일자']))
# 관리단체
gp=pd.read_excel(F['group'],header=None,skiprows=4)
for _,r in gp.iterrows():
    if pd.isna(r[2]): continue
    m=find2(str(r[2]).strip(),r[3],'관리단체')
    if m: m.setdefault('groups',[]).append(str(r[1]).strip())

# 좌표가 없는 유명 오름 보충 (공공데이터에 좌표 없음 → 대략값, 화면에 '대략적인 위치' 표시)
APPROX={'새별오름':(33.3663,126.3577),'사라봉':(33.5175,126.5459),'별도봉':(33.5196,126.5543),'산굼부리':(33.4340,126.6896),
 '산방산':(33.2394,126.3128),'절물오름(큰대나)':(33.4350,126.6280),'노꼬메큰오름':(33.3935,126.4015),'쇠머리오름':(33.4960,126.9665),
 '도두봉':(33.5076,126.4663),'원당봉':(33.5224,126.6106),'물찻':(33.4077,126.6618),'민오름(오라)':(33.4760,126.5150),'비양봉':(33.4065,126.2280)}
for nm,(la,lo) in APPROX.items():
    m=next((x for x in M if x['name']==nm or (nm=='민오름(오라)' and x['name']=='민오름' and '오라' in x['address'])),None)
    if m and 'lat' not in m: m.update(lat=la,lng=lo,approx=True,coordSrc='대략값')
    elif not m: print('APPROX 못찾음',nm)
REST={'물찻':'휴식년제 시행 중이라 출입이 통제돼요.','도너리오름':'휴식년제 시행 중이라 출입이 통제돼요.',
 '송악산':'휴식년제로 정상부와 정상 탐방로 출입이 통제돼요.','백약이오름':'휴식년제로 정상부 일부 출입이 통제돼요.'}
for m in M:
    if m['name'] in REST: m['restriction']=REST[m['name']]
print('\n'.join(log),file=sys.stderr)
print('total',len(M),'coords',sum('lat' in m for m in M),'trail',sum(m.get('trail',False) for m in M),
      'trail no coord',[m['name'] for m in M if m.get('trail') and 'lat' not in m])
print(note)

out=[]
for m in sorted(M,key=lambda x:x['name']):
    o=dict(id='o%d'%m['no'],name=m['name'],city=m['city'],address=m['address'].replace('제주특별자치도 ',''),
      rel=m['rel'],elev=m['elev'],area=m['area'],shape=m['shape'],trail=bool(m.get('trail')))
    if 'lat' in m: o.update(lat=round(m['lat'],6),lng=round(m['lng'],6))
    if m.get('approx'): o['approx']=True
    if m.get('desc'): o['desc']=m['desc']
    if 'parking' in m: o.update(parking=m['parking'],toilet=m['toilet'])
    if m.get('routes'): o['routes']=m['routes']
    if m.get('groups'): o['groups']=sorted(set(m['groups']))
    if m.get('restriction'): o['restriction']=m['restriction']
    out.append(o)
meta=dict(status='제주특별자치도 오름현황 (2024.3.31 기준)',trail='탐방로가 설치된 오름현황 (2026.1.31 기준)',
 facility='서귀포시 이용가능오름현황 (2025.8.5 기준)',route='제주시 등산로폐쇄구간지정현황 (2026.6.30 기준)',
 desc='제주오름요약설명 (2021.11.30 기준)',group='1단체 1오름 관리단체 지정현황 (2025.12월말 기준)')
js='/* 자동 생성 파일 — tools/build_oreum_data.py 로 다시 만들 수 있어요. 직접 고치지 마세요. */\nwindow.OREUM_META = '+json.dumps(meta,ensure_ascii=False)+';\nwindow.OREUM_DATA = '+json.dumps(out,ensure_ascii=False,separators=(',',':')).replace('},{','},\n{')+';\n'
open(OUT,'w',encoding='utf-8').write(js)
print('written',len(out),'with coords',sum('lat' in o for o in out),'approx',sum(o.get('approx',False) for o in out),'trail',sum(o['trail'] for o in out),
 'routes',sum('routes' in o for o in out),'groups',sum('groups' in o for o in out),'facility',sum('parking' in o for o in out))
