#!/usr/bin/env python3
"""Pure Python, deterministic JKU campus GLB builder."""
from __future__ import annotations
import io,json,math,random,struct,urllib.parse,urllib.request
from concurrent.futures import ThreadPoolExecutor,as_completed
from pathlib import Path
from typing import Sequence
from PIL import Image,ImageDraw
ROOT=Path(__file__).resolve().parents[2]; HERE=Path(__file__).resolve().parent; OUT=ROOT/'public/assets/map'; CACHE=HERE/'jku_osm.json'; ORTHO=HERE/'jku_ortho.jpg'
ORIGIN={'lat':48.3364,'lon':14.3212}; BBOX=(48.3338,14.3160,48.3392,14.3268); LIMIT=420.0

def project(lat,lon): return (round((lon-ORIGIN['lon'])*111320*math.cos(math.radians(ORIGIN['lat'])),3),round(-(lat-ORIGIN['lat'])*110540,3))
def request_bytes(url,timeout=6):
    with urllib.request.urlopen(urllib.request.Request(url,headers={'User-Agent':'JKU-Linz-Royale-map-builder/3.0'}),timeout=timeout) as r:return r.read()
def fallback_data():
    def rect(i,name,x,z,w,d,levels,kind='university'):
        p=[{'lat':ORIGIN['lat']-q[1]/110540,'lon':ORIGIN['lon']+q[0]/(111320*math.cos(math.radians(ORIGIN['lat'])))} for q in [(x-w/2,z-d/2),(x+w/2,z-d/2),(x+w/2,z+d/2),(x-w/2,z+d/2),(x-w/2,z-d/2)]]
        return {'type':'way','id':100000+i,'tags':{'building':kind,'name':name,'building:levels':str(levels)},'geometry':p}
    specs=[('Science Park 1',125,20,78,22,7),('Science Park 2',190,16,76,20,6),('Science Park 3',245,12,74,20,8),('Science Park 4',170,-12,74,20,7),('Science Park 5',235,-20,76,20,5),('Kepler Building',-30,30,90,54,4),('TNF Tower',-122,-5,30,30,14),('Hauptbibliothek',-58,95,58,44,3),('Mensa',-12,112,62,28,2),('Learning Center',42,92,55,34,3),('Technikum',-120,76,55,30,3)]
    items=[rect(i,*s) for i,s in enumerate(specs)]; pond=rect(99,'JKU Teich',-65,-40,70,42,1,'water'); pond['tags']={'natural':'water','name':'JKU Teich'}; items.append(pond)
    return {'version':2,'source':'bundled-fallback','origin':ORIGIN,'elements':items}
def fetch_osm():
    if CACHE.exists():
        try:
            d=json.loads(CACHE.read_text())
            if d.get('version')==2 and d.get('elements'): return d
        except Exception: pass
    south,west,north,east=BBOX; q=f'[out:json][timeout:30];(way[building]({south},{west},{north},{east});way[natural=water]({south},{west},{north},{east});way[water]({south},{west},{north},{east}););out geom;'
    for ep in ('https://overpass-api.de/api/interpreter','https://overpass.kumi.systems/api/interpreter'):
        try:
            d=json.loads(request_bytes(ep+'?'+urllib.parse.urlencode({'data':q}),8))
            if d.get('elements'):
                d={'version':2,'source':'overpass','origin':ORIGIN,'elements':d['elements']}; CACHE.write_text(json.dumps(d)); return d
        except Exception: pass
    return fallback_data()
def signed_area(p): return .5*sum(p[i][0]*p[(i+1)%len(p)][1]-p[(i+1)%len(p)][0]*p[i][1] for i in range(len(p)))
def clean_polygon(points,min_area=6):
    out=[]
    for q in points:
        if len(q)<2:continue
        p=[max(-LIMIT,min(LIMIT,float(q[0]))),max(-LIMIT,min(LIMIT,float(q[1])))]
        if not out or math.dist(p,out[-1])>1e-5:out.append(p)
    if len(out)>1 and math.dist(out[0],out[-1])<1e-5:out.pop()
    changed=True
    while changed and len(out)>=3:
        changed=False; nxt=[]
        for i,p in enumerate(out):
            a,b=out[i-1],out[(i+1)%len(out)]; cross=(p[0]-a[0])*(b[1]-p[1])-(p[1]-a[1])*(b[0]-p[0])
            if abs(cross)<1e-5 and math.dist(a,b)>1e-5:changed=True
            else:nxt.append(p)
        out=nxt
    if len(out)<3 or abs(signed_area(out))<min_area:return None
    if signed_area(out)<0:out.reverse()
    return out
def orient(a,b,c):return (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0])
def segments_cross(a,b,c,d):
    def between(p,q,r):return min(p[0],r[0])-1e-8<=q[0]<=max(p[0],r[0])+1e-8 and min(p[1],r[1])-1e-8<=q[1]<=max(p[1],r[1])+1e-8
    ab,ac,ad,bc=orient(a,b,c),orient(a,b,d),orient(c,d,a),orient(c,d,b)
    if ((ab>1e-8>ac)or(ab<-1e-8<ac)) and ((ad>1e-8>bc)or(ad<-1e-8<bc)):return True
    return (abs(ab)<1e-8 and between(a,c,b))or(abs(ac)<1e-8 and between(a,d,b))or(abs(ad)<1e-8 and between(c,a,d))or(abs(bc)<1e-8 and between(c,b,d))
def self_intersecting(p):
    for i,a in enumerate(p):
        b=p[(i+1)%len(p)]
        for j in range(i+1,len(p)):
            if j in (i,(i+1)%len(p),(i-1)%len(p)):continue
            if segments_cross(a,b,p[j],p[(j+1)%len(p)]):return True
    return False
def fallback_rect(p):
    xs=[q[0] for q in p]; zs=[q[1] for q in p]
    return [[min(xs),min(zs)],[max(xs),min(zs)],[max(xs),max(zs)],[min(xs),max(zs)]]
def ear_clip(p):
    if len(p)<3:return []
    if self_intersecting(p):return [(0,1,2),(0,2,3)] if len(p)>=4 else []
    left=list(range(len(p))); out=[]; guard=0
    def inside(q,a,b,c):return orient(a,b,q)>=-1e-8 and orient(b,c,q)>=-1e-8 and orient(c,a,q)>=-1e-8
    while len(left)>3 and guard<len(p)*len(p):
        guard+=1; found=False
        for k in range(len(left)):
            ia,ib,ic=left[k-1],left[k],left[(k+1)%len(left)]
            if orient(p[ia],p[ib],p[ic])<=1e-8:continue
            if any(j not in (ia,ib,ic) and inside(p[j],p[ia],p[ib],p[ic]) for j in left):continue
            out.append((ia,ib,ic));left.pop(k);found=True;break
        if not found:return [(0,1,2),(0,2,3)] if len(p)>=4 else []
    if len(left)==3:out.append(tuple(left))
    return out
def point_in_polygon(x,z,p):
    inside=False;j=len(p)-1
    for i,(xi,zi) in enumerate(p):
        xj,zj=p[j]
        if ((zi>z)!=(zj>z)) and x<(xj-xi)*(z-zi)/((zj-zi)or 1e-9)+xi:inside=not inside
        j=i
    return inside
def distance_to_poly(x,z,p):
    best=1e9
    for (ax,az),(bx,bz) in zip(p,p[1:]+p[:1]):
        dx,dz=bx-ax,bz-az;t=max(0,min(1,((x-ax)*dx+(z-az)*dz)/(dx*dx+dz*dz or 1e-9)));best=min(best,math.hypot(x-(ax+t*dx),z-(az+t*dz)))
    return best
def build_dataset(osm):
    buildings=[];water=[]
    for e in osm.get('elements',[]):
        tags,geom=e.get('tags',{}),e.get('geometry',[])
        if len(geom)<3:continue
        poly=clean_polygon([[*project(float(q['lat']),float(q['lon']))] for q in geom]);
        if not poly:continue
        if tags.get('building'):
            try:levels=float(tags.get('building:levels',1) or 1)
            except Exception:levels=1
            try:eh=float(tags.get('height',0) or 0)
            except Exception:eh=0
            name=tags.get('name') or tags.get('name:en') or tags.get('name:de') or 'Campus building'; h=eh if eh>2 else max(3.2,levels*3.2); cx=sum(q[0] for q in poly)/len(poly)
            material='science' if 'science park' in name.lower() or cx>80 else 'warm'; buildings.append({'id':f"bldg_{e.get('id')}",'name':name,'height':round(min(48,h),2),'material':material,'polygon':poly})
        if tags.get('natural')=='water' or tags.get('water') or tags.get('landuse')=='basin':water.append({'id':f"water_{e.get('id')}",'name':tags.get('name','JKU Teich'),'polygon':poly})
    specs=[('science-park-1','Science Park 1',128,15,42),('science-park-2','Science Park 2',194,10,42),('science-park-3','Science Park 3',250,8,42),('science-park-4','Science Park 4',174,-14,42),('science-park-5','Science Park 5',232,-22,42),('kepler-building','Kepler Gebäude',-32,32,32),('tnf-tower','TNF Turm',-118,-4,22),('learning-center','Learning Center / Library',35,91,24),('mensa','Mensa',-8,110,22),('jku-teich','JKU Teich',-66,-42,34)]
    for i,(_,name,x,z,r) in enumerate(specs):
        if not any(name.lower().split()[0] in b['name'].lower() for b in buildings):
            w,d=r*2,r*.62;buildings.append({'id':f'landmark_{i}','name':name,'height':18 if 'Science' in name else 10,'material':'science' if 'Science' in name else 'warm','polygon':[[x-w/2,z-d/2],[x+w/2,z-d/2],[x+w/2,z+d/2],[x-w/2,z+d/2]]})
    canonical_pond={'id':'jku-teich-canonical','name':'JKU Teich','polygon':[[-102,-58],[-30,-58],[-30,-26],[-102,-26]]}
    if not water or not any(abs(sum(q[0] for q in w['polygon'])/len(w['polygon'])+66)<80 and abs(sum(q[1] for q in w['polygon'])/len(w['polygon'])+42)<80 for w in water): water.append(canonical_pond)
    colliders=[]
    for b in buildings:
        xs=[q[0] for q in b['polygon']];zs=[q[1] for q in b['polygon']];colliders.append({'id':b['id'],'kind':'building','name':b['name'],'minX':min(xs),'maxX':max(xs),'minY':0,'maxY':b['height'],'minZ':min(zs),'maxZ':max(zs),'polygon':b['polygon']})
    water_zones=[{'id':w['id'],'name':w['name'],'polygon':w['polygon'],'y':.08} for w in water];landmarks=[{'id':i,'name':n,'x':x,'y':0,'z':z,'radius':r} for i,(_,n,x,z,r) in enumerate(specs)]
    def safe(x,z,c=2):return not any(point_in_polygon(x,z,b['polygon']) or distance_to_poly(x,z,b['polygon'])<c for b in colliders) and not any(point_in_polygon(x,z,w['polygon']) for w in water_zones)
    preferred=[(-145,-42),(-145,42),(-102,-12),(-101,100),(-75,4),(-52,-4),(0,60),(80,55),(118,55),(160,55),(205,48),(270,45),(116,-50),(205,-55),(280,-30),(-180,110)]
    candidates=[(x,z) for z in range(-270,271,24) for x in range(-330,331,24) if safe(x,z)]; ordered=[]
    for q in preferred+candidates:
        if q not in ordered and safe(*q):ordered.append(q)
    sp=[{'x':x,'y':0,'z':z,'landmark':min(landmarks,key=lambda l:(l['x']-x)**2+(l['z']-z)**2)['name']} for x,z in ordered[:32]]
    loot=[{'x':x+((i%3)-1)*5,'y':0,'z':z+((i%4)-1.5)*4,'tier':['common','common','rare','epic'][i%4]} for i,(x,z) in enumerate(ordered[:72])]
    hacks=[{'id':'wifi_sp1','type':'wifi_tower','name':'SP1 Campus Wi-Fi Array','x':128,'y':0,'z':-8,'landmark':'Science Park 1'},{'id':'wifi_pond','type':'wifi_tower','name':'Teich Sensor Array','x':-115,'y':0,'z':-12,'landmark':'JKU Teich'}]
    npcs=[{'id':'prof_compiler','role':'teacher','name':'Prof. Dr. Compiler','x':-75,'y':0,'z':4,'landmark':'Kepler Gebäude'},{'id':'mensa_sepp','role':'teacher','name':'Mensa Sepp','x':-8,'y':0,'z':138,'landmark':'Mensa'},{'id':'sysadmin_heli','role':'engineer','name':'Sysadmin Heli','x':20,'y':0,'z':64,'landmark':'Learning Center / Library'},{'id':'pond_dj','role':'engineer','name':'Pond DJ','x':-114,'y':0,'z':-12,'landmark':'JKU Teich'}]
    return {'origin':ORIGIN,'bounds':{'minX':-420,'maxX':420,'minZ':-340,'maxZ':340},'landmarks':landmarks,'colliders':colliders,'waterZones':water_zones,'spawnPoints':sp,'lootSpawns':loot,'hackNodes':hacks,'npcSpawns':npcs,'buildings':buildings}
def make_ortho():
    if ORTHO.exists() and Image.open(ORTHO).size==(2048,1536):return ORTHO.read_bytes(),True
    image=Image.new('RGB',(2048,1536),(73,102,57));d=ImageDraw.Draw(image);rng=random.Random(44)
    for _ in range(12000):x,y=rng.randrange(2048),rng.randrange(1536);d.point((x,y),fill=(48+rng.randrange(35),78+rng.randrange(42),42+rng.randrange(25)))
    image.save(ORTHO,quality=88,optimize=True);return ORTHO.read_bytes(),False
def facade_texture(kind):
    image=Image.new('RGB',(512,512),(137,147,151) if kind=='science' else (193,180,160));d=ImageDraw.Draw(image);rng=random.Random(121 if kind=='science' else 212)
    if kind=='science':
        for y in range(0,512,64):
            d.rectangle((0,y,511,y+33),fill=(105,117,122))
            for x in range(0,512,64):d.rectangle((x+5,y+5,x+57,y+29),fill=(31,51,65));d.line((x+5,y+29,x+57,y+29),fill=(165,187,193),width=2)
    else:
        for y in range(12,512,72):
            d.rectangle((0,y,511,y+28),fill=(43,53,57))
            for x in range(0,512,72):d.rectangle((x+5,y+5,x+63,y+22),fill=(75,105,116));d.line((x+5,y+22,x+63,y+22),fill=(219,194,158),width=2)
    for _ in range(1600):x,y=rng.randrange(512),rng.randrange(512);d.point((x,y),fill=(120+rng.randrange(70),130+rng.randrange(60),132+rng.randrange(55)))
    out=io.BytesIO();image.save(out,format='PNG',optimize=True);return out.getvalue()
class Geometry:
    def __init__(self):self.mesh={n:{'p':[],'n':[],'u':[],'i':[]} for n in ('ground','warm','science','roof','water','concrete','trunk','foliage','metal')}
    def faces(self,k,vertices,faces,uvs=None):
        m=self.mesh[k];uvs=uvs or [(v[0]*.02,v[2]*.02) for v in vertices]
        for face in faces:
            for a,b,c in ((face[0],face[j],face[j+1]) for j in range(1,len(face)-1)):
                A,B,C=vertices[a],vertices[b],vertices[c];n=[(B[1]-A[1])*(C[2]-A[2])-(B[2]-A[2])*(C[1]-A[1]),(B[2]-A[2])*(C[0]-A[0])-(B[0]-A[0])*(C[2]-A[2]),(B[0]-A[0])*(C[1]-A[1])-(B[1]-A[1])*(C[0]-A[0])];ln=math.sqrt(sum(q*q for q in n)) or 1;n=[q/ln for q in n];base=len(m['p'])//3
                for idx in (a,b,c):m['p']+=list(vertices[idx]);m['n']+=n;m['u']+=list(uvs[idx])
                m['i'] += [base,base+1,base+2]
    def box(self,k,x,y,z,sx,sy,sz):
        v=[(x+dx*sx/2,y+dy*sy/2,z+dz*sz/2) for dx,dy,dz in [(-1,-1,-1),(1,-1,-1),(1,1,-1),(-1,1,-1),(-1,-1,1),(1,-1,1),(1,1,1),(-1,1,1)]];self.faces(k,v,[(0,3,2,1),(4,5,6,7),(0,1,5,4),(1,2,6,5),(2,3,7,6),(3,0,4,7)])
    def ellipsoid(self,k,x,y,z,rx,ry,rz):
        seg,rings=10,5;v=[];f=[]
        for j in range(rings+1):
            a=math.pi*j/rings
            for i in range(seg):b=2*math.pi*i/seg;v.append((x+rx*math.sin(a)*math.cos(b),y+ry*math.cos(a),z+rz*math.sin(a)*math.sin(b)))
        for j in range(rings):
            for i in range(seg):a=j*seg+i;b=j*seg+(i+1)%seg;c=(j+1)*seg+(i+1)%seg;d=(j+1)*seg+i;f += [(a,b,c),(a,c,d)]
        self.faces(k,v,f)
def make_glb(data,ortho):
    g=Geometry();g.faces('ground',[(-420,0,-340),(420,0,-340),(420,0,340),(-420,0,340)],[(0,3,2,1)],[(0,1),(1,1),(1,0),(0,0)])
    for b in data['buildings']:
        p,h,k=b['polygon'],b['height'],b['material']; p=fallback_rect(p) if self_intersecting(p) else p; tris=ear_clip(p); top=[(q[0],h,q[1]) for q in p];uv=[((q[0]+420)/840,1-(q[1]+340)/680) for q in p];g.faces('roof',top,[(a,c,bb) for a,bb,c in tris],uv)
        for a,bb in zip(p,p[1:]+p[:1]):
            edge=math.dist(a,bb);v=[(a[0],-.5,a[1]),(bb[0],-.5,bb[1]),(bb[0],h,bb[1]),(a[0],h,a[1])];g.faces(k,v,[(0,3,2,1)],[(0,0),(edge/6,0),(edge/6,h/4),(0,h/4)])
        xs,zs=[q[0] for q in p],[q[1] for q in p];cx,cz=(min(xs)+max(xs))/2,(min(zs)+max(zs))/2;w,d=max(xs)-min(xs),max(zs)-min(zs)
        if h>8:g.box('roof',cx,h+.16,cz,w+.42,.32,d+.42);g.box('metal',cx+w*.18,h+.65,cz-d*.12,min(5,w*.18),.65,min(3,d*.2))
    for z in data['waterZones']:
        p=z['polygon'];g.faces('water',[(q[0],z['y'],q[1]) for q in p],[tuple(range(len(p)-1,-1,-1))],[((q[0]+420)/840,1-(q[1]+340)/680) for q in p])
    for x,z,sx,sz in [(-83,12,10,1),(-42,60,8,1),(90,18,12,1),(155,-4,9,1),(18,136,8,1)]:g.box('concrete',x,.65,z,sx,1.3,sz)
    for x,z in [(-145,-100),(-116,-140),(-70,-150),(80,-132),(290,120),(-185,165),(0,205),(155,185)]:g.box('trunk',x,2.1,z,.42,4.2,.42);g.ellipsoid('foliage',x,4,z,2.6,1.7,2.2);g.ellipsoid('foliage',x,5.3,z,2.1,1.5,1.8)
    colors={'ground':(1,1,1,1),'warm':(.67,.61,.52,1),'science':(.57,.62,.64,1),'roof':(.16,.18,.19,1),'water':(.05,.24,.30,.86),'concrete':(.51,.49,.45,1),'trunk':(.21,.09,.035,1),'foliage':(.07,.28,.08,1),'metal':(.30,.34,.35,1)};images=[ortho,facade_texture('science'),facade_texture('warm')];mimes=['image/jpeg','image/png','image/png'];binary=bytearray();views=[];accessors=[];materials=[];meshes=[];nodes=[]
    def append(raw,target=None):
        raw += b'\0'*((-len(raw))%4)
        while len(binary)%4:binary.append(0)
        o=len(binary);binary.extend(raw);v={'buffer':0,'byteOffset':o,'byteLength':len(raw)}
        if target:v['target']=target
        views.append(v);return len(views)-1
    def acc(t,c,count,v,minimum=None,maximum=None):
        q={'componentType':c,'count':count,'type':t,'bufferView':v};
        if minimum is not None:q['min']=minimum;q['max']=maximum
        accessors.append(q);return len(accessors)-1
    for image in images:append(image)
    for name,m in g.mesh.items():
        if not m['i']:continue
        assert len(m['p'])//3==len(m['n'])//3==len(m['u'])//2 and all(math.isfinite(x) and abs(x)<=500 for x in m['p']) and all(0<=i<len(m['p'])//3 for i in m['i'])
        pv,nv,uv,iv=append(struct.pack(f'<{len(m["p"])}f',*m['p']),34962),append(struct.pack(f'<{len(m["n"])}f',*m['n']),34962),append(struct.pack(f'<{len(m["u"])}f',*m['u']),34962),append(struct.pack(f'<{len(m["i"])}I',*m['i']),34963);pa=acc('VEC3',5126,len(m['p'])//3,pv,[min(m['p'][i::3]) for i in range(3)],[max(m['p'][i::3]) for i in range(3)]);na=acc('VEC3',5126,len(m['n'])//3,nv);ua=acc('VEC2',5126,len(m['u'])//2,uv);ia=acc('SCALAR',5125,len(m['i']),iv);tex={'ground':0,'roof':0,'science':1,'warm':2}.get(name);mat={'name':name,'pbrMetallicRoughness':{'baseColorFactor':list(colors[name]),'metallicFactor':.58 if name in ('science','metal','roof') else .05,'roughnessFactor':.38 if name in ('science','metal','water') else .74},'doubleSided':name=='water'}
        if tex is not None:mat['pbrMetallicRoughness']['baseColorTexture']={'index':tex}
        if name=='water':mat['alphaMode']='BLEND'
        mi=len(materials);materials.append(mat);meshes.append({'name':name,'primitives':[{'attributes':{'POSITION':pa,'NORMAL':na,'TEXCOORD_0':ua},'indices':ia,'material':mi}]});nodes.append({'mesh':len(meshes)-1,'name':name})
    for v in views:assert v['byteOffset']%4==0 and v['byteLength']%4==0
    gltf={'asset':{'version':'2.0','generator':'JKU pure-python map builder'},'scene':0,'scenes':[{'nodes':list(range(len(nodes)))}],'nodes':nodes,'meshes':meshes,'materials':materials,'images':[{'bufferView':i,'mimeType':m} for i,m in enumerate(mimes)],'textures':[{'sampler':0,'source':i} for i in range(3)],'samplers':[{'magFilter':9729,'minFilter':9987,'wrapS':10497,'wrapT':10497}],'bufferViews':views,'accessors':accessors,'buffers':[{'byteLength':len(binary)}]};j=json.dumps(gltf,separators=(',',':')).encode();j+=b' ' *((4-len(j)%4)%4);binary+=b'\0'*((-len(binary))%4);return b'glTF'+struct.pack('<II',2,12+8+len(j)+8+len(binary))+struct.pack('<I',len(j))+b'JSON'+j+struct.pack('<I',len(binary))+b'BIN\0'+binary
def main():
    OUT.mkdir(parents=True,exist_ok=True);data=build_dataset(fetch_osm());ortho,ok=make_ortho();(OUT/'jku-nav.json').write_text(json.dumps({k:v for k,v in data.items() if k!='buildings'},indent=2));glb=make_glb(data,ortho);(OUT/'jku-campus.glb').write_bytes(glb);print(f"Orthophoto: {'cached' if ok else 'fallback'}");print(f'Wrote {OUT/"jku-campus.glb"} ({len(glb)/1024/1024:.2f} MiB)');print(f"Buildings {len(data['buildings'])}, landmarks {len(data['landmarks'])}, spawns {len(data['spawnPoints'])}, NPCs {len(data['npcSpawns'])}")
if __name__=='__main__':main()
