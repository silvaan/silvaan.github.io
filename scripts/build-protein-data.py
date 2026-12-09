#!/usr/bin/env python3
"""Turn four PDB files into src/lib/protein-data.json, which the protein sim reads.

Usage: scripts/build-protein-data.py <dir with the .pdb files> <output.json>
The files come from https://files.rcsb.org/download/{1UBQ,1MBO,1EMA,4HHB}.pdb
"""
import sys, math, base64, struct, json, itertools
import numpy as np

AA = dict(ALA='A',ARG='R',ASN='N',ASP='D',CYS='C',GLN='Q',GLU='E',GLY='G',HIS='H',ILE='I',LEU='L',LYS='K',MET='M',MSE='M',PHE='F',PRO='P',SER='S',THR='T',TRP='W',TYR='Y',VAL='V')
ELEMENT = {'C':0,'N':1,'O':2,'S':3,'SE':3,'FE':4}
RADII = {'C':1.7,'N':1.55,'O':1.52,'S':1.8,'SE':1.8,'FE':1.4}

def parse(path, chains, hets):
    residues, het = [], []
    helices, strands = [], []
    for line in open(path):
        rec = line[:6].strip()
        if rec == 'ENDMDL': break
        if rec == 'HELIX':
            helices.append((line[19], int(line[21:25]), int(line[33:37])))
        elif rec == 'SHEET':
            strands.append((line[21], int(line[22:26]), int(line[33:37])))
        elif rec in ('ATOM','HETATM'):
            alt = line[16]
            if alt not in ' A': continue
            name, resn, ch, num = line[12:16].strip(), line[17:20].strip(), line[21], int(line[22:26])
            el = line[76:78].strip().upper()
            if el == 'H' or el == 'D': continue
            xyz = (float(line[30:38]), float(line[38:46]), float(line[46:54]))
            if ch not in chains: continue
            if resn in AA or resn == 'CRO':
                if not residues or residues[-1]['num'] != num or residues[-1]['chain'] != ch:
                    residues.append(dict(num=num, chain=ch, name=resn, atoms=[]))
                residues[-1]['atoms'].append((name, el, xyz))
            elif resn in hets:
                het.append((resn, ch, num, name, el, xyz))
    return residues, het, helices, strands

def split_cro(residues):
    """The GFP chromophore is three residues fused into one; give each its own bead."""
    out = []
    for r in residues:
        if r['name'] != 'CRO':
            out.append(r); continue
        own = {'1':[], '2':[], '3':[]}
        for a in r['atoms']:
            nm = a[0]
            key = '1' if nm in ('N1','CA1','CB1','CG1','OG1','C1') else '3' if nm in ('N3','CA3','C3','O3') else '2'
            own[key].append(a)
        for k, num, nm, ca, letter in (('1',65,'CRO','CA1','T'),('2',66,'CRO','CA2','Y'),('3',67,'CRO','CA3','G')):
            at = [('CA' if a[0]==ca else ('X'+a[0]), a[1], a[2]) for a in own[k]]
            out.append(dict(num=num, chain=r['chain'], name='CRO', atoms=at, letter=letter))
    return out

def frame(p, i, lo, hi):
    """The frame the atoms of residue i ride on, from its chain neighbours."""
    a, b = (i-1, i+1)
    if i == lo: a, b, o = i, i+2, i
    elif i == hi: a, b, o = i-2, i, i
    else: o = i
    m = i+1 if i==lo else i-1 if i==hi else i
    e1 = p[b]-p[a]; e1 = e1/np.linalg.norm(e1)
    e3 = np.cross(p[m]-p[a], p[b]-p[m]); n=np.linalg.norm(e3)
    e3 = e3/n if n>1e-6 else np.array([0,0,1.0])
    e2 = np.cross(e3,e1)
    return p[o], np.array([e1,e2,e3])

def sasa_fraction(xyz, rad, res_of, nres):
    """Shrake-Rupley: how much of each residue's side chain water can reach."""
    N=64
    g = math.pi*(3-5**.5)
    pts = np.array([[math.cos(g*k)*math.sqrt(1-(1-2*(k+.5)/N)**2), math.sin(g*k)*math.sqrt(1-(1-2*(k+.5)/N)**2), 1-2*(k+.5)/N] for k in range(N)])
    exp = np.zeros(len(xyz))
    W=1.4
    for a in range(len(xyz)):
        d2 = ((xyz-xyz[a])**2).sum(1)
        near = np.where((d2 < (rad+rad[a]+2*W)**2))[0]
        near = near[near!=a]
        s = xyz[a]+pts*(rad[a]+W)
        d = ((s[:,None,:]-xyz[near][None,:,:])**2).sum(2)
        hit = (d < (rad[near]+W)[None,:]**2).any(1)
        exp[a] = 1-hit.mean()
    return exp

def b64(b): return base64.b64encode(b).decode()

def build(cfg):
    residues, het, helices, strands = parse(cfg['file'], cfg['chains'], cfg['hets'])
    residues = split_cro(residues)
    # order by chain as listed
    residues = [r for c in cfg['chains'] for r in residues if r['chain']==c]
    # any residue with no CA is dropped
    residues = [r for r in residues if any(a[0]=='CA' for a in r['atoms'])]
    n = len(residues)
    ca = np.array([next(a[2] for a in r['atoms'] if a[0]=='CA') for r in residues])
    centre = ca.mean(0)
    ca = ca-centre
    chain_of = np.array([cfg['chains'].index(r['chain']) for r in residues])
    bounds = []
    for c in range(len(cfg['chains'])):
        ix = np.where(chain_of==c)[0]; bounds.append((int(ix[0]), int(ix[-1])))
    ss = np.zeros(n, dtype=int)
    for i,r in enumerate(residues):
        for ch,a,b in helices:
            if ch==r['chain'] and a<=r['num']<=b: ss[i]=1
        for ch,a,b in strands:
            if ch==r['chain'] and a<=r['num']<=b: ss[i]=2
    letters = ''.join(r.get('letter') or AA.get(r['name'],'X') for r in residues)
    # atoms
    all_xyz, all_el, all_res, all_kind, all_name = [], [], [], [], []
    for i,r in enumerate(residues):
        for nm,el,xyz in r['atoms']:
            all_xyz.append(np.array(xyz)-centre); all_el.append(el); all_res.append(i)
            all_kind.append(0 if nm in ('N','CA','C','O','OXT') else 1); all_name.append(nm)
    all_xyz=np.array(all_xyz); all_res=np.array(all_res); all_kind=np.array(all_kind)
    rad=np.array([RADII[e] for e in all_el])
    # contacts, on real atoms
    tree={}
    cell=4.5
    for k,x in enumerate(all_xyz):
        tree.setdefault(tuple((x//cell).astype(int)),[]).append(k)
    pair={}
    for a,x in enumerate(all_xyz):
        c=tuple((x//cell).astype(int))
        for d in itertools.product((-1,0,1),repeat=3):
            for b in tree.get((c[0]+d[0],c[1]+d[1],c[2]+d[2]),[]):
                if b<=a: continue
                i,j=all_res[a],all_res[b]
                if i==j: continue
                if i>j: i,j=j,i
                same=chain_of[i]==chain_of[j]
                if same and j-i<3: continue
                r2=((x-all_xyz[b])**2).sum()
                if r2>4.5**2: continue
                na,nb=all_name[a],all_name[b]
                hb = r2<3.5**2 and {na,nb}=={'N','O'}
                e=pair.setdefault((int(i),int(j)),[0,0])
                e[0]+=1
                e[1]=max(e[1],1 if hb else 0)
    cs=[(i,j,e[1]) for (i,j),e in sorted(pair.items()) if np.linalg.norm(ca[i]-ca[j])<14]
    # burial
    exp=sasa_fraction(all_xyz,rad,all_res,n)
    MAXASA=dict(A=129,R=274,N=195,D=193,C=167,Q=225,E=223,G=104,H=224,I=197,L=201,K=236,M=224,F=240,P=159,S=155,T=172,W=285,Y=263,V=174)
    burial=np.zeros(n)
    area=exp*4*math.pi*(rad+1.4)**2
    for i in range(n):
        burial[i]=1-min(1.0,area[all_res==i].sum()/MAXASA[letters[i]])
    # atoms in local frames
    loc=[]
    for k,x in enumerate(all_xyz):
        i=all_res[k]; c=chain_of[i]
        o,M=frame(ca,i,*bounds[c])
        l=M@(x-o)
        assert abs(l).max()<12.7, (i,abs(l).max(),all_name[k])
        loc.append(l)
    loc=np.array(loc)
    counts=[int((all_res==i).sum()) for i in range(n)]
    # hetero groups
    groups=[]
    keys=[]
    for h in het:
        if (h[0],h[1],h[2]) not in keys: keys.append((h[0],h[1],h[2]))
    for key in keys:
        at=[h for h in het if (h[0],h[1],h[2])==key]
        xyz=np.array([a[5] for a in at])-centre
        d=np.linalg.norm(all_xyz[:,None,:]-xyz[None,:,:],axis=2).min(1)
        near=sorted(set(int(i) for i in all_res[d<4.5]))
        if len(near)<3:
            d=np.linalg.norm(all_xyz[:,None,:]-xyz[None,:,:],axis=2).min(1)
            near=sorted(set(int(i) for i in all_res[d<8]))
        # the widest triangle of pocket residues
        best=None
        for a,b,c in itertools.combinations(near,3):
            u=ca[b]-ca[a]; v=ca[c]-ca[a]; ar=np.linalg.norm(np.cross(u,v))
            if best is None or ar>best[0]: best=(ar,(a,b,c))
        a,b,c=best[1]
        e1=ca[b]-ca[a]; e1/=np.linalg.norm(e1)
        e3=np.cross(ca[b]-ca[a],ca[c]-ca[a]); e3/=np.linalg.norm(e3)
        e2=np.cross(e3,e1)
        M=np.array([e1,e2,e3])
        l=(M@(xyz-ca[a]).T).T
        groups.append(dict(kind=key[0], anchors=[a,b,c], near=near,
            xyz=b64(np.round(l*100).astype('<i2').tobytes()),
            el=[ELEMENT[x[4]] for x in at]))
    I=np.round(ca*100).astype('<i2')
    data=dict(
        id=cfg['id'], name=cfg['name'], pdb=cfg['pdb'], chains=[list(b) for b in bounds],
        seq=letters, ss=''.join(str(x) for x in ss),
        ca=b64(I.tobytes()),
        counts=b64(np.array(counts,dtype='u1').tobytes()),
        atomXyz=b64(np.round(loc*10).astype('i1').tobytes()),
        atomEl=b64(np.array([ELEMENT[e] for e in all_el],dtype='u1').tobytes()),
        atomSide=b64(np.array(all_kind,dtype='u1').tobytes()),
        ci=b64(np.array([c[0] for c in cs],dtype='<u2').tobytes()),
        cj=b64(np.array([c[1] for c in cs],dtype='<u2').tobytes()),
        ct=b64(np.array([c[2] for c in cs],dtype='u1').tobytes()),
        burial=b64(np.round(burial*100).astype('u1').tobytes()),
        groups=groups,
    )
    oily=set('AVILMFWC')
    ob=[burial[i] for i in range(n) if letters[i] in oily]; pb=[burial[i] for i in range(n) if letters[i] not in oily and letters[i] not in 'GP']
    print(cfg['id'],'res',n,'atoms',len(all_xyz),'contacts',len(cs),'hb',sum(c[2] for c in cs),'helix',int((ss==1).sum()),'sheet',int((ss==2).sum()),'groups',[(g['kind'],g['anchors']) for g in groups],
          'oily buried %.0f%% polar buried %.0f%%'%(100*np.mean(ob),100*np.mean(pb)),'Rmax %.1f'%np.linalg.norm(ca,axis=1).max(), file=sys.stderr)
    return data

import os
P=sys.argv[1]+os.sep
cfgs=[
 dict(id='ubiquitin',name='Ubiquitin',pdb='1UBQ',file=P+'1UBQ.pdb',chains=['A'],hets=[]),
 dict(id='myoglobin',name='Myoglobin',pdb='1MBO',file=P+'1MBO.pdb',chains=['A'],hets=['HEM','OXY']),
 dict(id='gfp',name='Green fluorescent protein',pdb='1EMA',file=P+'1EMA.pdb',chains=['A'],hets=[]),
 dict(id='hemoglobin',name='Hemoglobin',pdb='4HHB',file=P+'4HHB.pdb',chains=['A','B','C','D'],hets=['HEM']),
]
out=[build(c) for c in cfgs]
json.dump(out,open(sys.argv[2],'w'),separators=(',',':'))
