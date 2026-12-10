#!/usr/bin/env python3
"""从第 73 / 74 / 75 期融灾榜单里各挖 500 道题，输出 data/puzzles-73.json / -74.json / -75.json。

数据来源（qdby_chinese 的 data/morimens/dzone/season<期>/，raw-teams 已归档到
H:/morimens_work/archive/dzone-raw-teams/，这里读的是按 <期>- 前缀整理过的一份）：
    <期>-battle-summary.jsonl.gz
    <期>-teams-*.jsonl.gz
    <期>-id-names.json
    <期>-meta.json

和早期脚本的三处差别（都必须照做，否则题是错的）：

1. **区域以关卡名为准**（`Zone N: ...` 里的 N），不再用 `sorted(stageGroupIds)` 的下标。
   73/74/75 三期的 stageGroupId 排序和 Zone 编号不一致（73 期排序是 1,3,2,5,4），
   按下标算会把二区和三区的题串到一起。
2. **神王·图鲁的实战 tid 是 153811**，字典里叫 15605（老 id）。不映射的话
   74 期 2793 行、75 期 2122 行全被当成未知唤醒体丢掉，而那正是这两期最常见的一张卡。
   （两个 id 都是「神王·图鲁 / Tulu: Godking / 本源 / 深海 / 伤害型」，见 data/version-270.json）
3. **命轮必须全部认得**：答案里少写一件命轮，玩家就会照着错答案答对，
   所以只要有人装备了字典里没有的命轮（141205 / 141202 / 155077 / 153745 / 156744 这几个 2.7.0 后的新轮），
   整行丢掉。牺牲的量很小（73 期 1100 行、74 期 2036 行、75 期 726 行），每区仍有 900 条以上可用。

首领不在数据里，按融灾地图（qdby_chinese 的 data/morimens/dzone-info/<期>.json，wave.group = stageGroupId）
逐区填下面的 BOSS 表；跑完还要 `python3 scripts/fix_boss_map.py` 保证全库一致。

用法：
    python3 scripts/build_puzzles_s73_75.py H:/work/tmp/det_src
"""
import argparse, gzip, json, random
from collections import Counter
from pathlib import Path

import build_puzzles_more as B

ROOT = B.ROOT
SEASONS = (73, 74, 75)
PER_SEASON = 500

# 实战 tid → 字典 tid（同一位唤醒体的两个客户端 id）
ALIAS = {'153811': '15605'}

# (期, 禁区) -> 首领怪物 id。取自 data/morimens/dzone-info/<期>.json：
# wave.group 与 stageGroupId 对应，wave 里的 cls == 'Boss' 那只。区域编号按关卡名 "Zone N" 对齐，
# 所以这里已经是「Zone 号 → 首领」，不是 wave 序号。
BOSS = {
    (73, 1): ['149106'],   # 无瑕的怜心
    (73, 2): ['49592'],    # 「空想利刃」
    (73, 3): ['14061'],    # 「铁镐」卢森
    (73, 4): ['131442'],   # 「缚命人」
    (73, 5): ['84437'],    # 「冷光」
    (74, 1): ['120935'],   # 「福音执事」
    (74, 2): ['118032'],   # 「海嗣神母」
    (74, 3): ['44480'],    # 「审判」的使徒
    (74, 4): ['23417'],    # 「沉渊者」
    (74, 5): ['52080'],    # 「致奥尔拉」
    (75, 1): ['49479'],    # 圣河努比亚
    (75, 2): ['14017'],    # 「鲸跃」
    (75, 3): ['59880'],    # 「N」
    (75, 4): ['13994'],    # 「渴血患者」
    (75, 5): ['23773'],    # 「奇术师」
}


def existing_ids(skip):
    """已入库的题 id（data/puzzles*.json 源文件；bank 分片是它们的产物，不算）。"""
    ids = set()
    for f in sorted((ROOT / 'data').glob('puzzles*.json')):
        if f.resolve() == skip.resolve():
            continue
        try:
            d = json.loads(f.read_text(encoding='utf-8'))
        except (json.JSONDecodeError, UnicodeDecodeError):
            continue
        for p in (d if isinstance(d, list) else d.get('puzzles', [])):
            if p.get('id') is not None:
                ids.add(str(p['id']))
    return ids


def collect(src, season, by_id, drop):
    ids = json.loads((src / ('%d-id-names.json' % season)).read_text(encoding='utf-8'))
    meta = json.loads((src / ('%d-meta.json' % season)).read_text(encoding='utf-8'))
    groups = sorted(meta['stageGroupIds'])
    bs = {}
    with gzip.open(src / ('%d-battle-summary.jsonl.gz' % season), 'rt', encoding='utf-8') as fh:
        for line in fh:
            r = json.loads(line)
            bs[r['battleUuid']] = r
    cands, seen = [], set()
    for rf in sorted(src.glob('%d-teams-*.jsonl.gz' % season)):
        with gzip.open(rf, 'rt', encoding='utf-8') as fh:
            for line in fh:
                row = json.loads(line)
                sig = row.get('rankSignature') or {}
                tm = (row.get('response') or {}).get('team') or {}
                b = bs.get(sig.get('battleUuid'))
                if not b or not tm.get('awakers') or not isinstance(tm.get('items'), dict):
                    continue
                items = tm['items']
                members, ok = [], True
                for a in tm['awakers']:
                    tid = str(a['tid'])
                    tid = ALIAS.get(tid, tid)
                    if tid not in by_id['awakener']:
                        ok = False
                        break
                    ws = a.get('weaponSlots')
                    ws = list(ws.values()) if isinstance(ws, dict) else (ws or [])
                    wheels, wheel_unknown = [], False
                    for w in sorted(ws, key=lambda x: x.get('slot', 0)):
                        t = (items.get(str(w['weaponUid'])) or {}).get('tid')
                        if t is None:
                            continue
                        if str(t) not in by_id['wheel']:
                            wheel_unknown = True
                            break
                        wheels.append(str(t))
                    if wheel_unknown:
                        ok = False
                        drop['wheel'] += 1
                        break
                    suits = Counter((items.get(str(x)) or {}).get('suitId') for x in a.get('trinkets') or [])
                    suit, cnt = suits.most_common(1)[0] if suits else (None, 0)
                    cov = str(suit) if suit is not None and str(suit) in by_id['covenant'] and cnt >= 3 else None
                    # 回放里的同一个人可能同时有本体和助战两条，优先取非助战
                    bd = next((x for x in b['awakers'] if ALIAS.get(str(x['tid']), str(x['tid'])) == tid
                               and not x.get('assist')), None) \
                        or next((x for x in b['awakers'] if ALIAS.get(str(x['tid']), str(x['tid'])) == tid), None)
                    if not bd:
                        ok = False
                        break
                    m = {'tid': tid, 'lv': a.get('level'), 'brk': a.get('breakLevel'), 'pot': a.get('potencyLevel'),
                         'wheels': wheels, 'cov': cov,
                         'dmg': bd.get('damage') or 0, 'blk': bd.get('block') or 0, 'heal': bd.get('heal') or 0,
                         'up': sum(x.get('upNum') or 0 for x in (a.get('slots') or [])),
                         'tal': sum(x.get('lv') or 0 for x in (a.get('talents') or {}).values())}
                    clv = B.card_total_lv(a.get('slots'))
                    if clv:
                        m['cardLv'] = clv
                    mlv = B.madness_lv(a.get('talents'))
                    if mlv:
                        m['madness'] = mlv
                    members.append(m)
                if not ok or len(members) != 4:
                    continue
                key = str(tm.get('keeperSkill'))
                if key not in by_id['key']:
                    drop['key'] += 1
                    continue
                stage = ids['stages'].get(str(b['stageTid'])) or {}
                sm = B.STAGE_RE.search(stage.get('name', ''))
                if sm:
                    zone = int(sm.group(1))
                elif b['stageGroupId'] in groups:
                    zone = groups.index(b['stageGroupId']) + 1
                else:
                    continue
                k = (row['uid'], zone)
                if k in seen:
                    continue
                seen.add(k)
                members.sort(key=lambda x: (-x['dmg'], -x['blk'], -x['heal']))
                if not (sum(m['dmg'] for m in members) > 0
                        and all((m['dmg'] + m['blk'] + m['heal']) > 0 for m in members)
                        and all(m['wheels'] and m['cov'] for m in members)):
                    drop['weak'] += 1
                    continue
                cands.append({
                    'season': season, 'zone': zone, 'threat': sm.group(2) if sm else '?',
                    'madness': stage.get('madness'),
                    'score': b['score'], 'rank': b['rank'], 'rounds': b['stageRoundCount'],
                    'bossRounds': b['bossBattleRoundCount'], 'cards': b['totalUseCard'],
                    'energy': b['totalEnergyCost'], 'maxBout': b['maxBoutDamage'],
                    'deathResist': b['deathResistCount'], 'hp': b['maxHp'], 'left': b['leftHp'],
                    'playerDmg': b.get('playerDamage') or 0, 'key': key,
                    'relics': [str(x) for x in b.get('relics', []) if str(x) in by_id['creation']],
                    'team': members, 'uuid': sig.get('battleUuid'), 'extra': bool(b.get('extraPass')),
                    'dmgComp': {'keeper': b.get('playerDamage') or 0,
                                'tentacle': b.get('maxTentacleDamage') or 0,
                                'counter': b.get('maxCounterAtt') or 0,
                                'strength': b.get('maxStrength') or 0,
                                'poison': b.get('maxPosion') or 0},
                    'uid': row['uid'],
                })
    return cands


def balanced_pick(cands, n, rng):
    """每个禁区 n/5 道；每步挑「四个成员当前出现次数最少」的（Σ 1/(1+c)^2 最大），让冷门角色也有题。"""
    zones = sorted({c['zone'] for c in cands})
    quota = {z: n // len(zones) for z in zones}
    for z in zones[: n - sum(quota.values())]:
        quota[z] += 1
    cnt = Counter()
    picked = []
    pool = {z: [c for c in cands if c['zone'] == z] for z in zones}
    for z in zones:
        rng.shuffle(pool[z])
    left = dict(quota)
    while any(left[z] > 0 for z in zones):
        for z in zones:
            if left[z] <= 0 or not pool[z]:
                left[z] = 0
                continue
            best, bs = None, -1.0
            for i, c in enumerate(pool[z]):
                s = sum(1.0 / (1 + cnt[m['tid']]) ** 2 for m in c['team'])
                if s > bs:
                    best, bs = i, s
            c = pool[z].pop(best)
            for m in c['team']:
                cnt[m['tid']] += 1
            picked.append(c)
            left[z] -= 1
    return picked, cnt


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('src')
    ap.add_argument('--n', type=int, default=PER_SEASON)
    ap.add_argument('--seed', type=int, default=20261210)
    args = ap.parse_args()
    src = Path(args.src)
    D = B.jl(ROOT / 'data/dictionary.json')
    by_id = {k: {str(e['id']) for e in v if e.get('id') is not None} for k, v in D.items() if isinstance(v, list)}
    names = {str(e['id']): e.get('zh') or e.get('name') for e in D['awakener']}
    rng = random.Random(args.seed)

    for season in SEASONS:
        out = ROOT / 'data' / ('puzzles-%d.json' % season)
        have = existing_ids(out)
        drop = Counter()
        cands = collect(src, season, by_id, drop)
        fresh, new_ids = [], set()
        for c in cands:
            c['id'] = '%d-%d-%d' % (season, c['zone'], c['uid'] % 100000)
            if c['id'] in have or c['id'] in new_ids:
                drop['idclash'] += 1
                continue
            new_ids.add(c['id'])
            fresh.append(c)
        print('第 %d 期：候选 %d，丢弃 %s，每区 %s'
              % (season, len(cands), dict(drop), dict(sorted(Counter(c['zone'] for c in fresh).items()))))
        picks, cnt = balanced_pick(fresh, args.n, rng)
        supply = Counter(m['tid'] for c in fresh for m in c['team'])
        vals = [cnt[t] for t in names if t in supply and cnt[t]]
        print('   选出 %d 道；唤醒体 %d 个，出现次数 最少 %s / 最多 %s / 平均 %.1f'
              % (len(picks), len(vals), min(vals) if vals else 0, max(vals) if vals else 0,
                 (sum(vals) / len(vals)) if vals else 0))
        pub = []
        for p in picks:
            p.pop('uid', None)
            secret = {'team': p['team'], 'key': p['key'], 'relics': p['relics']}
            q = {k: v for k, v in p.items() if k not in secret}
            q['boss'] = list(BOSS.get((season, p['zone']), []))
            q['nrel'] = len(p['relics'])
            q['clues'] = [{k: m[k] for k in ('dmg', 'blk', 'heal', 'up', 'tal')} for m in p['team']]
            q['ans'] = B.seal(p['id'], secret)
            q['diff'] = 2
            q['diffScore'] = 0
            pub.append(q)
        out.write_text(json.dumps({'seasons': [season], 'extra': True, 'puzzles': pub},
                                  ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
        print('   写入 %s（%d 道，%.1f MB）' % (out.name, len(pub), out.stat().st_size / 1048576))


if __name__ == '__main__':
    main()
