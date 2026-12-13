"""Read native ComfyUI execution time, excluding queue and file transfers."""


def execution_time(history):
    start = None
    for event in history.get("status", {}).get("messages") or ():
        if not isinstance(event, (list, tuple)) or len(event) != 2 or not isinstance(event[1], dict):
            continue
        name, details = event
        stamp = details.get("timestamp")
        if type(stamp) is not int:
            continue
        if name == "execution_start":
            start = stamp
        elif name in ("execution_success", "execution_error", "execution_interrupted") and start is not None and stamp >= start:
            return {"executionMs": stamp - start, "executionStartedAtMs": start}
    return {}
