import ast
import asyncio
import base64
import contextlib
import inspect
import io
import json
import mimetypes
import os
import shutil
import signal
import sys
import time
import traceback

os.environ.setdefault("MPLBACKEND", "Agg")
mimetypes.knownfiles = []
mimetypes.init([])

REQ_FD = 3
RESP_FD = 4
MAX_IMAGES = 6
MAX_FILES = 10
MAX_FILE_BYTES = 50 * 1024 * 1024
MAX_STDOUT_CHARS = 200_000
MAX_REPR_CHARS = 32_000
MAX_GLOBALS = 64
MAX_GLOBAL_PREVIEW_CHARS = 120
GLOBALS_TIME_BUDGET_SECS = 0.2
RESULT_VAR = "__syrup_cell_result__"

__main_ns = {"__name__": "__main__", "__builtins__": __builtins__}
__shown = []
__presented = []
__presented_dir = os.environ.get("SYRUP_STAGING_DIR") or os.path.join(
    os.getcwd(), ".deepseek_presented"
)


class _CappedStringIO(io.StringIO):
    def __init__(self, limit):
        super().__init__()
        self._limit = limit
        self._written = 0
        self._truncated = False

    def write(self, s):
        if not s:
            return 0
        remaining = self._limit - self._written
        if remaining <= 0:
            self._truncated = True
            return len(s)
        if len(s) > remaining:
            super().write(s[:remaining])
            self._written += remaining
            self._truncated = True
            return len(s)
        super().write(s)
        self._written += len(s)
        return len(s)


def __fmt_error(e):
    tb = e.__traceback__
    while tb is not None and tb.tb_frame.f_code.co_filename != "<cell>":
        tb = tb.tb_next
    return "".join(traceback.format_exception(type(e), e, tb))


def __to_pil(obj):
    from PIL import Image

    if isinstance(obj, Image.Image):
        return obj
    if isinstance(obj, (bytes, bytearray, memoryview)):
        return Image.open(io.BytesIO(bytes(obj)))
    if isinstance(obj, (str, os.PathLike)):
        return Image.open(obj)
    if hasattr(obj, "savefig"):
        buf = io.BytesIO()
        obj.savefig(buf, format="png", bbox_inches="tight")
        buf.seek(0)
        return Image.open(buf)
    if hasattr(obj, "__array__"):
        import numpy as np

        a = np.asarray(obj)
        if a.dtype != np.uint8:
            a = a.astype("float64")
            lo, hi = float(a.min()), float(a.max())
            a = ((a - lo) / ((hi - lo) or 1) * 255).astype(np.uint8)
        if a.ndim == 3 and a.shape[2] == 1:
            a = a[:, :, 0]
        return Image.fromarray(a)
    raise TypeError(
        "show() takes a PIL image, numpy array, image bytes, file path or matplotlib figure, not "
        + type(obj).__name__
    )


def __encode(img, max_side=1024):
    img = img.copy()
    if img.mode not in ("RGB", "L"):
        img = img.convert("RGB")
    img.thumbnail((max_side, max_side))
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=80)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def show(*images, max_side=1024):
    """Attach images to this call's result so the model (and the user) can see them."""
    for obj in images:
        __shown.append(__encode(__to_pil(obj), max_side))


def present_file(path, name=None, mime_type=None):
    """Offer a file from the Python workspace to the user as a download."""
    src = os.fspath(path)
    st = os.stat(src)
    if st.st_size > MAX_FILE_BYTES:
        raise ValueError(
            f"present_file: {src} is {st.st_size} bytes; the limit is 50 MB"
        )
    if len(__presented) >= MAX_FILES:
        raise ValueError("present_file: at most 10 files per call")
    display_name = name or os.path.basename(src) or "file"
    guessed = mime_type or mimetypes.guess_type(display_name)[0] or "application/octet-stream"
    os.makedirs(__presented_dir, mode=0o700, exist_ok=True)
    staged_name = f"{len(__presented):02d}_{os.path.basename(display_name)}"
    staged_path = os.path.join(__presented_dir, staged_name)
    shutil.copyfile(src, staged_path)
    __presented.append(
        {
            "name": display_name,
            "mimeType": guessed,
            "stagedPath": staged_path,
            "size": st.st_size,
        }
    )
    return f"{display_name} ({st.st_size} bytes) is ready for the user to download"


def uploads_dir():
    """Return the read-only directory where chat attachments are mounted."""
    return os.environ.get("SYRUP_UPLOADS_DIR") or os.path.join(os.getcwd(), "uploads")


def outputs_dir():
    """Return the per-session outputs directory shared with file tools and File Preview."""
    return os.environ.get("SYRUP_OUTPUTS_DIR") or os.path.join(os.getcwd(), "outputs")


def project_dirs():
    """Return the active project directories (or [cwd] when no project is selected)."""
    raw = os.environ.get("SYRUP_PROJECT_DIRS")
    if raw:
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, list) and parsed:
                return [str(p) for p in parsed]
        except Exception:
            pass
    return [os.getcwd()]


__main_ns["show"] = show
__main_ns["present_file"] = present_file
__main_ns["uploads_dir"] = uploads_dir
__main_ns["outputs_dir"] = outputs_dir
__main_ns["project_dirs"] = project_dirs

__PREBOUND_HELPERS = {
    "show": show,
    "present_file": present_file,
    "uploads_dir": uploads_dir,
    "outputs_dir": outputs_dir,
    "project_dirs": project_dirs,
}


def __one_line(text, limit=MAX_GLOBAL_PREVIEW_CHARS):
    flat = " ".join(str(text).split())
    if len(flat) > limit:
        return flat[: max(1, limit - 1)] + "…"
    return flat


def __preview_value(val):
    cls = type(val)
    mod = getattr(cls, "__module__", "")
    tname = cls.__name__
    try:
        if mod.startswith("pandas") and tname == "DataFrame":
            cols = [str(c) for c in list(val.columns)[:8]]
            suffix = ", …" if len(val.columns) > 8 else ""
            return __one_line(f"({len(val)}x{len(val.columns)}, cols={cols}{suffix})")
        if mod.startswith("pandas") and tname == "Series":
            return __one_line(f"(len={len(val)}, dtype={val.dtype})")
        if hasattr(val, "shape") and hasattr(val, "dtype"):
            return __one_line(f"(shape={val.shape}, dtype={val.dtype})")
        if isinstance(val, dict):
            keys = list(val.keys())[:6]
            return __one_line(f"len={len(val)}, keys={keys!r}")
        if isinstance(val, (list, tuple, set, frozenset)):
            return f"len={len(val)}"
        if isinstance(val, (str, bytes, bytearray)):
            if len(val) > 60:
                return __one_line(f"len={len(val)} {val[:48]!r}")
            return __one_line(repr(val))
        if tname == "module":
            return __one_line(getattr(val, "__name__", repr(val)))
        if tname in ("function", "builtin_function_or_method", "type"):
            return __one_line(getattr(val, "__qualname__", getattr(val, "__name__", tname)))
        return __one_line(repr(val))
    except Exception:
        return f"<{tname}>"


def __summarize_globals():
    deadline = time.monotonic() + GLOBALS_TIME_BUDGET_SECS
    items = []
    for k in sorted(k for k in __main_ns.keys() if isinstance(k, str)):
        if len(items) >= MAX_GLOBALS or time.monotonic() > deadline:
            break
        if k in ("_", RESULT_VAR):
            continue
        if k.startswith("__") and k.endswith("__") and len(k) >= 4:
            continue
        val = __main_ns.get(k)
        if k in __PREBOUND_HELPERS and val is __PREBOUND_HELPERS[k]:
            continue
        items.append(
            {
                "name": k,
                "typeName": type(val).__name__,
                "preview": __preview_value(val),
            }
        )
    return items


def __collect_figures():
    plt = sys.modules.get("matplotlib.pyplot")
    if plt is None:
        return []
    import warnings

    images = []
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        for num in plt.get_fignums():
            images.append(__encode(__to_pil(plt.figure(num))))
    plt.close("all")
    return images


def __compile_cell(code):
    tree = ast.parse(code, filename="<cell>", mode="exec")
    has_trailing_expr = False
    if tree.body and isinstance(tree.body[-1], ast.Expr):
        last_expr = tree.body.pop()
        assign = ast.Assign(
            targets=[ast.Name(id=RESULT_VAR, ctx=ast.Store())],
            value=last_expr.value,
        )
        tree.body.append(assign)
        ast.fix_missing_locations(tree)
        has_trailing_expr = True
    compiled = compile(
        tree,
        "<cell>",
        "exec",
        flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT,
    )
    return compiled, has_trailing_expr


def __clear_presented_dir():
    if not os.path.isdir(__presented_dir):
        return
    try:
        with os.scandir(__presented_dir) as it:
            for entry in it:
                try:
                    if entry.is_dir(follow_symlinks=False):
                        shutil.rmtree(entry.path, ignore_errors=True)
                    else:
                        os.unlink(entry.path)
                except OSError:
                    pass
    except OSError:
        pass


def __run_cell(code, loop):
    __shown.clear()
    __presented.clear()
    __clear_presented_dir()
    __main_ns.pop(RESULT_VAR, None)

    out_buf = _CappedStringIO(MAX_STDOUT_CHARS)
    result = None
    error = None
    interrupted = False

    try:
        compiled, has_trailing_expr = __compile_cell(code)
        with contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(out_buf):
            coro = eval(compiled, __main_ns)
            if inspect.iscoroutine(coro):
                loop.run_until_complete(coro)
        if has_trailing_expr and RESULT_VAR in __main_ns:
            value = __main_ns.pop(RESULT_VAR)
            if value is not None:
                __main_ns["_"] = value
                raw_repr = repr(value)
                if len(raw_repr) > MAX_REPR_CHARS:
                    result = raw_repr[:MAX_REPR_CHARS] + "\n… [repr truncated]"
                else:
                    result = raw_repr
    except KeyboardInterrupt as e:
        interrupted = True
        error = __fmt_error(e)
    except BaseException as e:
        error = __fmt_error(e)
    finally:
        __main_ns.pop(RESULT_VAR, None)

    try:
        images = __shown + __collect_figures()
    except BaseException as e:
        images = list(__shown)
        error = (error or "") + __fmt_error(e)

    dropped = max(0, len(images) - MAX_IMAGES)
    stdout = out_buf.getvalue()
    if out_buf._truncated:
        stdout += "\n… [stdout truncated by worker]"
    return {
        "stdout": stdout,
        "result": result,
        "error": error,
        "interrupted": interrupted,
        "images": images[:MAX_IMAGES],
        "dropped": dropped,
        "files": list(__presented),
        "globals": __summarize_globals(),
    }


def __main():
    # Ensure SIGINT raises KeyboardInterrupt during cell execution.
    signal.signal(signal.SIGINT, signal.default_int_handler)

    req_file = os.fdopen(REQ_FD, "r", encoding="utf-8", buffering=1)
    resp_file = os.fdopen(RESP_FD, "w", encoding="utf-8", buffering=1)

    def send(payload):
        resp_file.write(json.dumps(payload, ensure_ascii=False) + "\n")
        resp_file.flush()

    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)

    send({"type": "ready", "pid": os.getpid()})

    while True:
        try:
            line = req_file.readline()
        except KeyboardInterrupt:
            # Stray SIGINT while idle between cells: ignore and keep waiting.
            continue
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        req = json.loads(line)
        req_id = req["id"]
        code = req["code"]
        outcome = __run_cell(code, loop)
        outcome["id"] = req_id
        outcome["type"] = "result"
        send(outcome)

    try:
        loop.close()
    except Exception:
        pass


if __name__ == "__main__":
    __main()
