"""换背景图：把任意图片出成运行时用的 WebP + 预览 PNG + 注入用 base64。

用法：
  python scripts/prep-bg.py "C:\\path\\to\\new-bg.png"

产物（assets/）：
  logo-neon-wm.webp  运行时图片（有损 WebP，q=82，method=6）
  logo-neon-wm.png   保底预览（原分辨率）
  logo-neon-wm.b64   注入用 base64（单行，无换行）
"""
import base64
import os
import sys
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
BASE = os.path.abspath(os.path.join(HERE, "..", "assets"))
SOURCE = os.path.join(BASE, "source", "sakura-katana.png")
DEFAULT_SRC = SOURCE if os.path.exists(SOURCE) else os.path.join(BASE, "logo-neon-wm.png")
MAX_W = 1920


def main() -> int:
    src = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_SRC
    if not os.path.exists(src):
        print("missing:", src)
        return 1
    img = Image.open(src)
    img.load()
    if img.mode != "RGB":
        # 背景图按不透明处理：RGBA 垫到黑底，避免透明处变成随机色
        if img.mode == "RGBA":
            bg = Image.new("RGB", img.size, (11, 11, 15))
            bg.paste(img, mask=img.split()[-1])
            img = bg
        else:
            img = img.convert("RGB")
    if img.width > MAX_W:
        h = round(img.height * MAX_W / img.width)
        img = img.resize((MAX_W, h), Image.LANCZOS)

    webp = os.path.join(BASE, "logo-neon-wm.webp")
    png = os.path.join(BASE, "logo-neon-wm.png")
    b64 = os.path.join(BASE, "logo-neon-wm.b64")

    img.save(webp, "WEBP", quality=82, method=6)
    img.save(png, "PNG", optimize=True)
    with open(b64, "w", encoding="ascii", newline="") as f:
        f.write(base64.b64encode(open(webp, "rb").read()).decode("ascii"))

    print("size", img.size)
    print("webp", os.path.getsize(webp), "png", os.path.getsize(png), "b64", os.path.getsize(b64))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
