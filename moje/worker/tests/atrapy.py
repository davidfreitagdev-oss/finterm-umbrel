"""Atrapy programů pro testy role nástrojů: python atrapy.py JMÉNO [argumenty programu].

Chování řídí obsah vstupního souboru: za značkou #MOJE následuje na jednom řádku JSON, například
{"pages": [{"text": "…", "repeat": 3, "ocr": "…"}], "crash": "tesseract", "sleep": {"tesseract": 30}}.
Soubor bez značky (zkušební PDF ze samotestu, ticho WAV) se zpracuje jako skutečný.
Každé volání se zapíše do souboru z MOJE_TEST_ZAZNAM (argumenty, pracovní složka, číslo procesu).
"""
import json
import os
import re
import signal
import struct
import sys
import time

MARK = b"#MOJE"
PAGE_KEYS = ("ocr", "ocr_rotated", "crash", "sleep", "stderr", "rotate", "conf", "fail")


def record(name, args):
    path = os.environ.get("MOJE_TEST_ZAZNAM")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write(json.dumps({"program": name, "args": args, "cwd": os.getcwd(), "pid": os.getpid()}) + "\n")


def directives(path):
    try:
        with open(path, "rb") as f:
            data = f.read()
    except OSError:
        return {}, b""
    i = data.find(MARK)
    if i < 0:
        return {}, data
    end = data.find(b"\n", i)
    try:
        return json.loads(data[i + len(MARK):end if end > 0 else None]), data
    except ValueError:
        return {}, data


def pnm(info):
    return b"P5\n1 1\n255\n\0\n" + MARK + json.dumps(info).encode() + b"\n"


def behave(d, name):
    if d.get("stderr"):
        sys.stderr.write(d["stderr"])
        sys.stderr.flush()
    sleep = d.get("sleep") or {}
    if name in sleep:
        time.sleep(sleep[name])
    if d.get("crash") == name:
        if os.name == "posix":
            os.kill(os.getpid(), signal.SIGSEGV)
        os.abort()
    if d.get("fail") == name:
        sys.exit(1)


def arg_after(args, flag, default=None):
    return args[args.index(flag) + 1] if flag in args else default


def sample_text(data):
    m = re.search(rb"\((.*?)\) Tj", data)
    return m.group(1).decode("latin-1") if m else ""


def tesseract(args):
    langs = os.environ.get("MOJE_TEST_JAZYKY", "ces eng deu osd").split()
    if "--list-langs" in args:
        print(f'List of available languages in "/atrapa/tessdata/" ({len(langs)}):')
        for lang in langs:
            print(lang)
        return 0
    d, _data = directives(args[0])
    behave(d, "tesseract")
    wanted = arg_after(args, "-l", "eng").split("+")
    if any(lang not in langs for lang in wanted):
        sys.stderr.write("Error opening data file\nFailed loading language 'xxx'\nTesseract couldn't load any languages!\n")
        return 1
    if arg_after(args, "--psm") == "0":
        print(f"Page number: 0\nOrientation in degrees: 0\nRotate: {d.get('rotate', 0)}\nOrientation confidence: 5.00")
        return 0
    pages = d.get("tiff_pages") or [d.get("ocr_rotated") if d.get("flipped") and "ocr_rotated" in d else d.get("ocr", "")]
    conf = d.get("conf", 91.5)
    rows = ["level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext"]
    for page_no, text in enumerate(pages, 1):
        rows.append(f"1\t{page_no}\t0\t0\t0\t0\t0\t0\t100\t100\t-1\t")
        for line_no, line in enumerate(text.split("\n"), 1):
            for word_no, word in enumerate(line.split(), 1):
                rows.append(f"5\t{page_no}\t1\t1\t{line_no}\t{word_no}\t0\t0\t10\t10\t{conf}\t{word}")
    sys.stdout.buffer.write(("\n".join(rows) + "\n").encode("utf-8"))
    return 0


def pdfinfo(args):
    d, data = directives(args[-1])
    behave(d, "pdfinfo")
    if d.get("password"):
        sys.stderr.write("Command Line Error: Incorrect password\n")
        return 1
    pages = d.get("pages")
    if pages is None:
        if b"%PDF-" not in data[:1024] or b"/Type /Page " not in data:
            sys.stderr.write("Syntax Error: Couldn't find trailer dictionary\n")
            return 1
        pages = [{}] * data.count(b"/Type /Page ")
    print("Producer:       atrapa")
    print(f"Pages:          {len(pages)}")
    first, last = int(arg_after(args, "-f", 1)), int(arg_after(args, "-l", len(pages)))
    for n in range(first, min(last, len(pages)) + 1):
        width, height = pages[n - 1].get("size", [595.276, 841.89])
        print(f"Page {n:>4} size: {width} x {height} pts")
    return 0


def pdftotext(args):
    d, data = directives(args[-2])
    behave(d, "pdftotext")
    n = int(arg_after(args, "-f", 1))
    page = d["pages"][n - 1] if "pages" in d else {"text": sample_text(data)}
    text = page.get("text", "") * page.get("repeat", 1)
    sys.stdout.buffer.write(text.encode("utf-8") + b"\f")
    return 0


def pdftoppm(args):
    d, data = directives(args[-2])
    behave(d, "pdftoppm")
    n = int(arg_after(args, "-f", 1))
    if "pages" in d:
        page = d["pages"][n - 1]
        info = {k: page[k] for k in PAGE_KEYS if k in page}
    else:
        info = {"ocr": sample_text(data)}
    with open(args[-1] + ".pgm", "wb") as f:
        f.write(pnm(info))
    return 0


def djpeg(args):
    d, _data = directives(args[-1])
    behave(d, "djpeg")
    sys.stdout.buffer.write(pnm({k: d[k] for k in PAGE_KEYS if k in d}))
    return 0


def pamflip(args):
    d, _data = directives(args[-1])
    behave(d, "pamflip")
    d["flipped"] = args[:-1]
    sys.stdout.buffer.write(pnm(d))
    return 0


def heif_convert(args):
    d, _data = directives(args[-2])
    behave(d, "heif_convert")
    width, height = d.get("size", [100, 80])
    sof = b"\xff\xc0" + struct.pack(">HBHHB", 11, 8, height, width, 1) + b"\x01\x11\x00"
    with open(args[-1], "wb") as f:
        f.write(b"\xff\xd8" + sof + b"\xff\xda\x00\x02" + MARK + json.dumps({k: d[k] for k in PAGE_KEYS if k in d}).encode() + b"\n\xff\xd9")
    return 0


def ffmpeg(args):
    src, out = arg_after(args, "-i"), args[-1]
    d, data = directives(src)
    behave(d, "ffmpeg")
    if d:
        seconds = float(d.get("duration", 1))
    elif data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        seconds = max(0, len(data) - 44) / 32000
    else:
        sys.stderr.write("Invalid data found when processing input\n")
        return 1
    seconds = min(seconds, float(arg_after(args, "-t", seconds)))
    n = int(seconds * 32000)
    with open(out, "wb") as f:
        f.write(b"RIFF" + struct.pack("<I", 36 + n) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, 16000, 32000, 2, 16) + b"data" + struct.pack("<I", n))
        f.write(bytes(n))
    with open(out + ".moje.json", "w", encoding="utf-8") as f:
        json.dump({k: d[k] for k in ("text", "crash", "sleep", "stderr", "fail") if k in d}, f)
    return 0


def whisper(args):
    wav = arg_after(args, "-f")
    try:
        with open(wav + ".moje.json", encoding="utf-8") as f:
            d = json.load(f)
    except (OSError, ValueError):
        d = {}
    behave(d, "whisper")
    with open(arg_after(args, "-of") + ".json", "w", encoding="utf-8") as f:
        text = d.get("text", "")
        json.dump({"transcription": [{"text": f" {part}"} for part in text.split("|") if part]}, f, ensure_ascii=False)
    return 0


PROGRAMS = {"tesseract": tesseract, "pdfinfo": pdfinfo, "pdftotext": pdftotext, "pdftoppm": pdftoppm, "djpeg": djpeg,
            "pamflip": pamflip, "heif_convert": heif_convert, "ffmpeg": ffmpeg, "whisper": whisper}

if __name__ == "__main__":
    name, args = sys.argv[1], sys.argv[2:]
    record(name, args)
    sys.exit(PROGRAMS[name](args))
