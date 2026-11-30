# -*- coding: utf-8 -*-
"""把 2.7.0 的内容补进战报侦探的 data/dictionary.json

只做增量：新增命轮 / 密契 / 造物，补造物中文名，给唤醒体挂上客户端档案。
不改已有条目的使用率、关键词等字段。
"""
import json, io, os, re, shutil, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = sys.argv[1] if len(sys.argv) > 1 else r'H:/work/tmp/qdbyrep270'
CLIENT = sys.argv[2] if len(sys.argv) > 2 else r'H:/work/tmp/econ/client270.json'
CLIENT_RELIC = r'H:/work/tmp/econ/relics270.json'

D = json.load(io.open(os.path.join(ROOT, 'data/dictionary.json'), encoding='utf-8'))
pool = json.load(io.open(os.path.join(SRC, 'data/morimens/game/tier-pool.json'), encoding='utf-8'))['kinds']
details = json.load(io.open(os.path.join(SRC, 'data/morimens/game/tier-details.json'), encoding='utf-8'))['items']
gear = json.load(io.open(os.path.join(SRC, 'data/morimens/replay-gear.json'), encoding='utf-8'))
relics_cfg = json.load(io.open(os.path.join(SRC, 'data/morimens/replay-relics.json'), encoding='utf-8'))['relics']
client = json.load(io.open(CLIENT, encoding='utf-8'))
client_relics = json.load(io.open(CLIENT_RELIC, encoding='utf-8'))

A_SRC = os.path.join(SRC, 'assets/morimens')


def meta(kind, pid):
    d = details.get('%s:%s' % (kind, pid)) or {}
    m = (d.get('m') or [''])[0]
    parts = [x.strip() for x in m.split('·')] if m else []
    desc = [{'h': (x['h'][0] or ''), 't': (x['t'][0] or '')} for x in (d.get('x') or [])]
    return parts, desc


def copy(src, dst_dir, name=None):
    if not src or not os.path.exists(src):
        return False
    dst = os.path.join(ROOT, 'assets', dst_dir, name or os.path.basename(src))
    if os.path.exists(dst):
        return True
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    shutil.copyfile(src, dst)
    return True


def norm(s):
    return (s or '').strip().lower()


existing = {k: {norm(x.get('en')) for x in D[k]} for k in ('wheel', 'covenant', 'creation')}
by_pid = {k: {x.get('pid'): x for x in D[k] if x.get('pid')} for k in ('wheel', 'covenant', 'creation')}
renamed = []
added = {'wheel': 0, 'covenant': 0, 'creation': 0}

# ---------------- 命轮
wheel_tid = {norm(v['en']): tid for tid, v in gear['wheels'].items()}
for it in pool['wheel']:
    if norm(it['en']) in existing['wheel']:
        continue
    if it['id'] in by_pid['wheel']:
        old = by_pid['wheel'][it['id']]
        renamed.append((old.get('en'), it['en']))
        old['en'] = it['en']
        old['zh'] = it['zh'] or old.get('zh')
        old['img'] = 'assets/wheel/' + os.path.basename(it['img']).replace('Weapon_Full', 'Weapon_Mini')
        old['big'] = 'assets/wheelbig/' + os.path.basename(it['img'])
        copy(os.path.join(A_SRC, it['img'].replace('assets/morimens/', '')), 'wheelbig')
        copy(os.path.join(A_SRC, 'wheels/Mini', os.path.basename(it['img']).replace('Weapon_Full', 'Weapon_Mini')), 'wheel')
        continue
    parts, desc = meta('wheel', it['id'])
    full = it['img'].replace('assets/morimens/', '')
    full_name = os.path.basename(full)
    mini_name = full_name.replace('Weapon_Full', 'Weapon_Mini')
    copy(os.path.join(A_SRC, full), 'wheelbig')
    copy(os.path.join(A_SRC, 'wheels/Mini', mini_name), 'wheel')
    tid = wheel_tid.get(norm(it['en']))
    D['wheel'].append({
        'id': tid or ('p:' + it['id']), 'pid': it['id'], 'en': it['en'], 'zh': it['zh'],
        'realm': parts[0] if parts else '', 'rarity': parts[1] if len(parts) > 1 else '',
        'meta': ' · '.join(parts[2:]) if len(parts) > 2 else '',
        'img': 'assets/wheel/' + mini_name, 'big': 'assets/wheelbig/' + full_name,
        'desc': desc, 'real': bool(tid), 'use': None,
    })
    added['wheel'] += 1

# ---------------- 密契
cov_tid = {norm(v['en']): tid for tid, v in gear['covenants'].items()}
for it in pool['covenant']:
    if norm(it['en']) in existing['covenant']:
        continue
    if it['id'] in by_pid['covenant']:
        old = by_pid['covenant'][it['id']]
        renamed.append((old.get('en'), it['en']))
        old['en'] = it['en']
        old['zh'] = it['zh'] or old.get('zh')
        continue
    parts, desc = meta('covenant', it['id'])
    icon = os.path.basename(it['img'])
    copy(os.path.join(A_SRC, it['img'].replace('assets/morimens/', '')), 'covenant')
    tid = cov_tid.get(norm(it['en']))
    if not desc:
        g = next((v for v in gear['covenants'].values() if norm(v['en']) == norm(it['en'])), None)
        desc = [{'h': '%d 件套' % e['pieces'], 't': e['desc']} for e in (g or {}).get('effects', [])]
    D['covenant'].append({
        'id': tid or ('p:' + it['id']), 'pid': it['id'], 'en': it['en'], 'zh': it['zh'],
        'img': 'assets/covenant/' + icon, 'desc': desc, 'real': bool(tid), 'use': None,
    })
    added['covenant'] += 1

# ---------------- 造物（含中文名补齐）
cfg_by_en = {norm(v['en']): (tid, v) for tid, v in relics_cfg.items()}
client_by_icon = {}
for v in client_relics.values():
    stem = os.path.splitext(os.path.basename(v.get('icon') or ''))[0].lower()
    client_by_icon.setdefault(stem, []).append(v)


def strip_rich(s):
    if not isinstance(s, str):
        return s
    s = re.sub(r'<([A-Za-z0-9_]+):([^<>]*)>', lambda m: m.group(2), s)
    return s.strip()


def zh_for_relic(entry):
    stem = os.path.splitext(os.path.basename(entry.get('img') or ''))[0].lower()
    cand = client_by_icon.get(stem) or []
    seen = [strip_rich(c['name']) for c in cand if strip_rich(c['name'])]
    uniq = list(dict.fromkeys(seen))
    if len(uniq) == 1:
        return uniq[0]
    if len(uniq) > 1:
        # 同一图标常有「本体 / 强化(+)」两条，按英文名的 + 号对齐
        plus = norm(entry.get('en')).endswith('+')
        pick = [x for x in uniq if x.endswith('+') == plus]
        if len(pick) == 1:
            return pick[0]
    return None


relic_filled = 0
for e in D['creation']:
    if e.get('zh') and re.search(r'[\u4e00-\u9fff]', e['zh']):
        continue
    z = zh_for_relic(e)
    if z:
        e['zh'] = z
        relic_filled += 1

for it in pool['relic']:
    if norm(it['en']) in existing['creation']:
        continue
    if it['id'] in by_pid['creation']:
        old = by_pid['creation'][it['id']]
        renamed.append((old.get('en'), it['en']))
        old['en'] = it['en']
        old['zh'] = (it['zh'] if it.get('zh') else None) or old.get('zh') or it['en']
        continue
    parts, desc = meta('relic', it['id'])
    icon = os.path.basename(it['img'])
    copy(os.path.join(A_SRC, it['img'].replace('assets/morimens/', '')), 'creation')
    tid, cfg = cfg_by_en.get(norm(it['en']), (None, None))
    zh = it.get('zh') if it.get('zh') and re.search(r'[\u4e00-\u9fff]', it['zh']) else None
    if not zh:
        zh = zh_for_relic({'img': 'assets/creation/' + icon})
    if not zh and cfg:
        zh = cfg.get('zh')
    D['creation'].append({
        'id': tid or ('p:' + it['id']), 'pid': it['id'], 'en': it['en'], 'zh': zh or it['en'],
        'rarity': parts[1] if len(parts) > 1 else '',
        'kind': parts[0] if parts else '',
        'owner': parts[2].replace('专属：', '') if len(parts) > 2 else '',
        'img': 'assets/creation/' + icon, 'desc': desc, 'real': bool(tid), 'use': None,
    })
    added['creation'] += 1

# ---------------- 唤醒体档案（客户端 AwakerConfig）
by_ing = {}
for a in client['awakeners']:
    ing = (a.get('ingameId') or '').split('_')[0]
    if ing:
        by_ing[ing] = a
by_en = {norm(a.get('nameEn')): a for a in client['awakeners'] if a.get('nameEn')}
by_zh = {norm(a.get('name')): a for a in client['awakeners'] if a.get('name')}

bio_n = 0
for e in D['awakener']:
    src = (by_ing.get(str(e.get('id') or '').split('_')[0]) or by_en.get(norm(e.get('en')))
           or by_zh.get(norm(e.get('en'))) or by_zh.get(norm(e.get('zh'))))
    if not src:
        continue
    e['bio'] = {
        'name': src['name'], 'en': src.get('nameEn'), 'quality': src.get('quality'),
        'birthday': src.get('birthday'), 'height': src.get('height'), 'weight': src.get('weight'),
        'voice': src.get('voiceActor'), 'painter': src.get('painter'),
        'intro': src.get('intro'), 'profile': src.get('profile'), 'slogan': src.get('slogan'),
        'chapter': src.get('chapter'),
    }
    if src.get('name') and re.search(r'[\u4e00-\u9fff]', src['name']):
        e['zh'] = src['name']
    # 旧字段（灰机 wiki 抓的）缺的，用客户端补上；已有的不覆盖
    for k, v in (('bd', src.get('birthday')), ('sex', src.get('gender')),
                 ('height', src.get('height')), ('weight', src.get('weight'))):
        if v and not e.get(k):
            e[k] = v
    if e.get('rarity') in ('Genesis', 'GENESIS'):
        e['rarity'] = '本源'
    if src.get('nameEn') and e.get('en') and e['en'] != src['nameEn']:
        e['en'] = src['nameEn']
    bio_n += 1

json.dump(D, io.open(os.path.join(ROOT, 'data/dictionary.json'), 'w', encoding='utf-8'),
          ensure_ascii=False, separators=(',', ':'))
print('added', added, 'renamed', renamed, 'relic zh filled', relic_filled, 'bios', bio_n)
print('now', {k: len(v) for k, v in D.items() if isinstance(v, list)})
