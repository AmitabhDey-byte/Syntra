"""Versioned market snapshot changes for spectator streams."""

COLLECTIONS = {"agents": "id", "jobs": "key", "events": "id", "negotiations": "job", "swarms": "key"}
ECONOMY_COLLECTIONS = {"nodes": "id", "edges": "id", "recentFlows": "id"}


def index_collection(items, key):
    if not isinstance(items, list) or any(not isinstance(item, dict) or key not in item for item in items):
        return None
    index = {item[key]: item for item in items}
    return index if len(index) == len(items) else None


def diff_view(previous, current, collections):
    replacements = {}
    changes = {}
    for name, value in current.items():
        old = previous.get(name)
        if name in previous and old == value:
            continue
        key = collections.get(name)
        old_index = index_collection(old, key) if key else None
        new_index = index_collection(value, key) if key else None
        if old_index is None or new_index is None:
            replacements[name] = value
            continue
        changes[name] = {
            "key": key,
            "order": list(new_index),
            "upsert": [item for item_id, item in new_index.items() if old_index.get(item_id) != item],
        }
    return {"replace": replacements, "collections": changes,
            "remove": [name for name in previous if name not in current]}


def market_delta(previous, current, base, revision):
    # Economy has its own keyed collections. A new ledger event usually changes
    # only one or two graph edges plus the recent flow list.
    old_economy = previous.get("economy")
    new_economy = current.get("economy")
    if isinstance(old_economy, dict) and isinstance(new_economy, dict):
        top_previous = {key: value for key, value in previous.items() if key != "economy"}
        top_current = {key: value for key, value in current.items() if key != "economy"}
        change = diff_view(top_previous, top_current, COLLECTIONS)
        if old_economy != new_economy:
            change["economy"] = diff_view(old_economy, new_economy, ECONOMY_COLLECTIONS)
    else:
        change = diff_view(previous, current, COLLECTIONS)
    return {"kind": "delta", "base": base, "revision": revision, **change}
