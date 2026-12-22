#!/usr/bin/env python3
"""Ask a local vision model where each event without a confirmed place was taken.

Uses the owner's family, folder and photo notes and confirmed places as hints, and
writes DATA_DIR/suggestions.json for the review page. Keeps running: an event is
looked at again when its notes change. Nothing is applied to the library.

Env: DATA_DIR, LLM_URL (OpenAI-compatible chat completions), LLM_MODEL,
     optional LLM_API_KEY and WAKE_MAC (wake the model machine when unreachable).
"""
import base64, collections, hashlib, io, json, os, socket, sqlite3, time, urllib.error, urllib.request

from PIL import Image

DATA = os.environ['DATA_DIR']
URL = os.environ['LLM_URL']
MODEL = os.environ['LLM_MODEL']
PHOTOS = 8
OUT = os.path.join(DATA, 'suggestions.json')


def load(name, default):
    try:
        with open(os.path.join(DATA, name)) as f:
            return json.load(f)
    except FileNotFoundError:
        return default


def save(results):
    with open(OUT + '.part', 'w') as f:
        json.dump(results, f, ensure_ascii=False, indent=1)
    os.replace(OUT + '.part', OUT)


def jpeg(path):
    im = Image.open(os.path.join(DATA, path)).convert('RGB')
    im.thumbnail((1024, 1024))
    buf = io.BytesIO()
    im.save(buf, 'JPEG', quality=85)  # pixels only, no metadata
    return 'data:image/jpeg;base64,' + base64.b64encode(buf.getvalue()).decode()


def pending(db, results):
    """Undecided events whose notes changed since we last looked; noted and big ones first."""
    events = load('event-places.json', {'events': []})['events']
    notes = load('review-notes.json', {'family': '', 'photos': {}})
    confirmed = [f"{e['eventName']} ({', '.join(map(str, e['years']))}): {e['city']}, {e['country']}"
                 for e in events if e.get('confirmed')]
    todo = []
    for ev in events:
        # placed or left out; "don't know" (confirmed false, still in the game) is worth a try
        if ev.get('confirmed') or (ev.get('confirmed') is False and ev.get('gameEligible') is False):
            continue
        rows = db.execute(
            "select id, display_path, location_source, place_city, place_country from media "
            "where event_key = ? and kind = 'photo' and status = 'ready' order by taken_at, id",
            (ev['eventKey'],)).fetchall()
        if not rows:
            continue
        own = {r[0]: notes['photos'][r[0]] for r in rows if r[0] in notes['photos']}
        key = hashlib.sha256(json.dumps([notes['family'], ev.get('note'), own], sort_keys=True).encode()).hexdigest()
        if results.get(ev['eventKey'], {}).get('key') != key:
            todo.append((ev, rows, own, key))
    todo.sort(key=lambda t: (not (t[0].get('note') or t[2]), -t[0]['count']))
    return todo, notes['family'], confirmed


def ask(ev, rows, own, family, confirmed):
    noted = [r for r in rows if r[0] in own][:PHOTOS]
    rest = [r for r in rows if r[0] not in own]
    n = PHOTOS - len(noted)
    pick = noted + ([rest[i * len(rest) // n] for i in range(n)] if len(rest) > n > 0 else rest[:n])
    content = []
    for r in pick:
        content.append({'type': 'image_url', 'image_url': {'url': jpeg(r[1])}})
        o = own.get(r[0], {})
        said = [o.get('note'), o.get('place') and f"taken in {o['place']['city']}, {o['place']['country']}"]
        if any(said):
            content.append({'type': 'text', 'text': 'Family note on the photo above: ' + '; '.join(filter(None, said))})
    gps = collections.Counter(f'{r[3]}, {r[4]}' for r in rows if r[2] == 'exif' and r[3])
    lines = [
        'These photos come from one folder of a French family\'s archive. Work out where they were taken.',
        'The family\'s notes are the most reliable evidence; then signs, language, landscape and architecture.',
        f'Folder name: "{ev["eventName"]}", years {", ".join(map(str, ev["years"]))}. The name may or may not name a place.',
    ]
    if family:
        lines.append(f'About the family: {family}')
    if ev.get('note'):
        lines.append(f'Family note on this folder: {ev["note"]}')
    if gps:
        lines.append('Camera GPS of some photos in this folder: ' + '; '.join(p for p, _ in gps.most_common(3)))
    if confirmed:
        lines.append('Places the family confirmed for other folders:\n' + '\n'.join(confirmed[:80]))
    lines.append(
        'Answer with JSON only: {"town": "nearest town, or empty", "country": "", "lat": 0.0, "lon": 0.0, '
        '"confidence": "low|medium|high", "findings": "one or two sentences: what you saw or used", '
        '"question": "one short question whose answer would settle the place, or empty"}. '
        'The right region is good enough. When a family note names a town, an area or a region, even hesitantly, '
        'answer with a town there and say at least "medium"; if it names several, pick the main one. '
        'Otherwise say "low" unless something visible really identifies the place. '
        'Write findings and question in the language of the family notes.')
    content.append({'type': 'text', 'text': '\n'.join(lines)})
    headers = {'content-type': 'application/json'}
    if os.environ.get('LLM_API_KEY'):
        headers['authorization'] = 'Bearer ' + os.environ['LLM_API_KEY']
    body = {'model': MODEL, 'max_tokens': 6000, 'temperature': 0.2, 'messages': [{'role': 'user', 'content': content}]}
    with urllib.request.urlopen(urllib.request.Request(URL, json.dumps(body).encode(), headers), timeout=900) as res:
        reply = json.load(res)['choices'][0]['message']['content']
    return json.loads(reply[reply.index('{'):reply.rindex('}') + 1])


def wake(mac):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
    s.sendto(b'\xff' * 6 + bytes.fromhex(mac.replace(':', '')) * 16, ('255.255.255.255', 9))
    s.close()


def main():
    db_file = os.path.join(DATA, 'photo-planet.db')
    while True:
        results = load('suggestions.json', {})
        with sqlite3.connect(f'file:{db_file}?mode=ro', uri=True) as db:
            todo, family, confirmed = pending(db, results)
        if not todo:
            time.sleep(30)
            continue
        ev, rows, own, key = todo[0]  # one at a time, so new notes are picked up next
        try:
            try:
                answer = ask(ev, rows, own, family, confirmed)
            except ValueError:  # now and then the reply is not valid JSON
                answer = ask(ev, rows, own, family, confirmed)
        except urllib.error.HTTPError as e:
            print(f'model server said {e.code}', flush=True)
            time.sleep(60)
            continue
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            print(f'model server unreachable: {e}', flush=True)
            if os.environ.get('WAKE_MAC'):
                wake(os.environ['WAKE_MAC'])
            time.sleep(60)
            continue
        except Exception as e:  # unreadable answer or photo: note it and move on
            answer = {'error': type(e).__name__}
        results[ev['eventKey']] = {**answer, 'key': key}
        save(results)
        print(f'done, {len(todo) - 1} to go', flush=True)


if __name__ == '__main__':
    main()
