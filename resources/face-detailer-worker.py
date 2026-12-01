"""Private CPU face detection. No networking, downloads, or image writes.

Reads one JSON request per line on stdin and answers each with one JSON line on stdout, so the
app can keep it running between pictures instead of paying the Python, OpenCV and torch start-up
every time. A failed request answers {"error": ...} and the worker keeps going.
"""
import os
import sys
import json
import hashlib
import threading
import time
import math
import contextlib
from pathlib import Path

ROOT = Path(sys.argv[1]).resolve()
VENDOR = Path(sys.argv[2]).resolve()
MODEL = Path(sys.argv[3]).resolve()
MODEL_SHA = sys.argv[4]
OWNER = int(sys.argv[5])
THREADS = max(1, min(16, int(sys.argv[6]))) if len(sys.argv) > 6 else 2
DETECTORS = {}


def checked_path(filename):
    given = Path(filename)
    if not given.is_absolute() or ".." in given.parts:
        raise RuntimeError("Face detector paths must be absolute private paths.")
    cursor = given
    while cursor != cursor.parent:
        if cursor.is_symlink() or cursor.is_junction():
            raise RuntimeError("Face detector paths cannot contain links or junctions.")
        cursor = cursor.parent
    resolved = given.resolve(strict=True)
    if not resolved.is_relative_to(ROOT):
        raise RuntimeError("Face detector files must stay in this studio.")
    return resolved


def watch_owner():
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel.OpenProcess(0x00100000, False, OWNER)
        if not handle:
            os._exit(1)
        kernel.WaitForSingleObject(handle, 0xFFFFFFFF)
        kernel.CloseHandle(handle)
        os._exit(0)
    else:
        while True:
            if os.getppid() != OWNER:
                os._exit(0)
            time.sleep(0.5)


def setup():
    threading.Thread(target=watch_owner, daemon=True).start()
    checked_path(VENDOR)
    checked_path(MODEL)
    with MODEL.open("rb") as model_file:
        if hashlib.file_digest(model_file, "sha256").hexdigest() != MODEL_SHA:
            raise RuntimeError("The detector model differs from its pinned identity.")
    # Isolated mode ignores inherited PYTHONPATH. Only the verified vendor is added.
    sys.path.insert(0, str(VENDOR))
    import cv2 as cv
    if cv.__version__ != "4.13.0" or not Path(cv.__file__).resolve().is_relative_to(VENDOR):
        raise RuntimeError("The private detector imported an unexpected OpenCV build.")
    cv.setNumThreads(THREADS)
    cv.ocl.setUseOpenCL(False)


def detect(request):
    import cv2 as cv
    import numpy as np
    source = checked_path(request["filename"])
    if not source.is_relative_to(ROOT / "inputs") or source.stat().st_size > 64 * 1024 * 1024:
        raise RuntimeError("The source must be a bounded private input image.")
    content = source.read_bytes()
    if hashlib.sha256(content).hexdigest() != request["sha256"]:
        raise RuntimeError("The source changed before face detection.")
    width, height = request["width"], request["height"]
    if not isinstance(width, int) or not isinstance(height, int) or min(width, height) < 1 or max(width, height) > 8192 or width * height > 4194304:
        raise RuntimeError("The source exceeds the initial 4 megapixel face profile.")
    image = cv.imdecode(np.frombuffer(content, dtype=np.uint8), cv.IMREAD_COLOR)
    if image is None or image.shape[:2] != (height, width):
        raise RuntimeError("The source dimensions do not match the saved image.")
    profile = request["profile"]
    if profile not in ("illustrated", "anime", "photographic"):
        raise RuntimeError("Unknown face detector profile.")
    confidence = request["confidence"]
    if not isinstance(confidence, (float, int)) or not math.isfinite(confidence) or not 0.1 <= confidence <= 0.99:
        raise RuntimeError("Invalid face detection threshold.")
    frames = []
    for side in ([320, 640] if profile == "photographic" else [640, 320] if profile == "illustrated" else [640]):
        scale = min(1, side / max(width, height))
        frame = {"width": max(1, math.floor(width * scale + 0.5)), "height": max(1, math.floor(height * scale + 0.5))}
        if profile == "illustrated" or frame not in frames:
            frames.append(frame)
    started = time.monotonic()
    candidates = []
    detector = load_detector(profile, confidence)
    if profile == "illustrated":
        import torch
    for frame_index, frame in enumerate(frames):
        if profile == "illustrated" and frame_index == 1 and candidates:
            break
        size = (frame["width"], frame["height"])
        resized = image if size == (width, height) else cv.resize(image, size, interpolation=cv.INTER_LINEAR if profile == "illustrated" else cv.INTER_AREA)
        if profile == "anime":
            gray = cv.equalizeHist(cv.cvtColor(resized, cv.COLOR_BGR2GRAY))
            boxes = detector.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=5, minSize=(24, 24))
            for x, y, w, h in boxes:
                candidates.append({"frame": frame_index, "box": {"x": int(x), "y": int(y), "width": int(w), "height": int(h)}})
        elif profile == "illustrated":
            # Retry at 320 only if the normal 640 pass accepted no face.
            side = 640 if frame_index == 0 else 320
            left, top = (side - size[0]) // 2, (side - size[1]) // 2
            padded = np.full((side, side, 3), 114, dtype=np.uint8)
            padded[top:top + size[1], left:left + size[0]] = resized
            tensor = torch.from_numpy(np.ascontiguousarray(padded[:, :, ::-1].transpose(2, 0, 1))).float().unsqueeze(0) / 255
            with torch.inference_mode(), contextlib.redirect_stdout(sys.stderr):
                prediction, prototypes = detector(tensor)[0]
                rows = prediction[0].T.numpy()
            if rows.shape != (sum((side // stride) ** 2 for stride in (8, 16, 32)), 42) or not np.isfinite(rows).all():
                raise RuntimeError("YOLO returned an unexpected face prediction layout.")
            # Six class scores follow xywh; 32 mask coefficients follow those.
            # Only class 0 (face) can enter the existing feathered face-box pipeline.
            rows = rows[rows[:, 4:10].argmax(axis=1) == 0, :5]
            boxes, scores = [], []
            for x, y, w, h, score in rows:
                if float(score) < confidence:
                    continue
                x, y = float(x - w / 2 - left), float(y - h / 2 - top)
                if w <= 0 or h <= 0 or x >= size[0] or y >= size[1] or x + w <= 0 or y + h <= 0:
                    continue
                boxes.append([x, y, float(w), float(h)])
                scores.append(float(score))
            for index in cv.dnn.NMSBoxes(boxes, scores, float(confidence), 0.3):
                x, y, w, h = boxes[int(index)]
                candidates.append({"frame": frame_index, "box": {"x": x, "y": y, "width": w, "height": h}, "score": scores[int(index)]})
        else:
            detector.setInputSize(size)
            _, faces = detector.detect(resized)
            for face in ([] if faces is None else faces):
                values = list(map(float, face))
                if len(values) != 15 or not all(map(math.isfinite, values)):
                    raise RuntimeError("YuNet returned invalid coordinates.")
                x, y, w, h = values[:4]
                candidates.append({"frame": frame_index, "box": {"x": x, "y": y, "width": w, "height": h}, "score": values[14], "landmarks": [{"x": values[i], "y": values[i + 1]} for i in range(4, 14, 2)]})
    candidates.sort(key=lambda face: (-face.get("score", 0), -(face["box"]["width"] * face["box"]["height"] / (frames[face["frame"]]["width"] * frames[face["frame"]]["height"])), face["box"]["y"], face["box"]["x"]))
    return {"opencv": cv.__version__, "width": width, "height": height, "frames": frames, "candidates": candidates[:128], "candidateCount": len(candidates), "durationMs": (time.monotonic() - started) * 1000}


def load_detector(profile, confidence):
    """Loads each detector once per worker; the model file was verified when the worker started."""
    import cv2 as cv
    key = (profile, float(confidence)) if profile == "photographic" else profile
    if key in DETECTORS:
        return DETECTORS[key]
    if profile == "anime":
        detector = cv.CascadeClassifier(str(MODEL))
        if detector.empty():
            raise RuntimeError("The anime cascade could not be loaded.")
    elif profile == "illustrated":
        # Only the publisher-pinned face checkpoint above is accepted. Never load user pickles.
        # Inference imports the model architecture only, not training, plotting or package setup.
        config = ROOT / "cache" / "face-detailer" / "yolo"
        for directory in (ROOT / "cache" / "face-detailer", config, config / "Ultralytics"):
            if directory.exists():
                checked_path(directory)
            else:
                checked_path(directory.parent)
                directory.mkdir()
        settings_file = config / "Ultralytics" / "settings.json"
        if settings_file.exists():
            checked_path(settings_file)
        os.environ.update(YOLO_CONFIG_DIR=str(config), YOLO_OFFLINE="true", YOLO_AUTOINSTALL="false", YOLO_VERBOSE="false", CUDA_VISIBLE_DEVICES="-1")
        def offline(event, args):
            if event in ("socket.connect", "socket.getaddrinfo", "subprocess.Popen"):
                raise RuntimeError("The face detector cannot connect to a network or install packages.")
        sys.addaudithook(offline)
        with contextlib.redirect_stdout(sys.stderr):
            import torch
            import ultralytics
            from ultralytics.nn.tasks import SegmentationModel
            if ultralytics.__version__ != "8.4.104" or not Path(ultralytics.__file__).resolve().is_relative_to(VENDOR):
                raise RuntimeError("The private detector imported an unexpected YOLO build.")
            torch.set_num_threads(THREADS)
            detector = torch.load(MODEL, map_location="cpu", weights_only=False)["model"].float().eval()
            if not isinstance(detector, SegmentationModel) or detector.names != {0: "face", 1: "penis", 2: "pussy", 3: "anus", 4: "sheath", 5: "pawpads"}:
                raise RuntimeError("The furry detector returned an unexpected class map.")
    else:
        detector = cv.FaceDetectorYN.create(str(MODEL), "", (320, 320), float(confidence), 0.3, 5000, cv.dnn.DNN_BACKEND_OPENCV, cv.dnn.DNN_TARGET_CPU)
    DETECTORS[key] = detector
    return detector


def serve():
    setup()
    while True:
        request_bytes = sys.stdin.buffer.readline(16385)
        if not request_bytes:
            return
        try:
            if len(request_bytes) > 16384:
                raise RuntimeError("The detector request exceeds its limit.")
            result = detect(json.loads(request_bytes))
        except Exception as error:
            result = {"error": str(error) or type(error).__name__}
        print(json.dumps(result, allow_nan=False, separators=(",", ":")), flush=True)


if __name__ == "__main__":
    try:
        serve()
    except Exception as error:
        print(str(error), file=sys.stderr, flush=True)
        sys.exit(1)
