from pathlib import Path

from PIL import Image, ImageDraw


ROOT = Path(__file__).resolve().parents[1]
BUILD_DIR = ROOT / "build"
PNG_PATH = BUILD_DIR / "icon.png"
ICO_PATH = BUILD_DIR / "icon.ico"


def rounded_rectangle(draw: ImageDraw.ImageDraw, box, radius, fill):
    draw.rounded_rectangle(box, radius=radius, fill=fill)


def main() -> None:
    BUILD_DIR.mkdir(exist_ok=True)

    size = 1024
    image = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)

    rounded_rectangle(draw, (64, 64, 960, 960), 220, (14, 14, 16, 255))
    rounded_rectangle(draw, (148, 148, 876, 876), 176, (26, 26, 29, 255))
    rounded_rectangle(draw, (196, 196, 828, 828), 152, (32, 107, 255, 255))

    rounded_rectangle(draw, (286, 330, 738, 700), 112, (14, 14, 16, 255))
    rounded_rectangle(draw, (330, 378, 694, 652), 86, (255, 255, 255, 235))

    draw.ellipse((388, 458, 500, 570), fill=(32, 107, 255, 255))
    draw.ellipse((524, 458, 636, 570), fill=(32, 107, 255, 255))
    rounded_rectangle(draw, (422, 602, 602, 642), 20, (32, 107, 255, 255))

    image.save(PNG_PATH)
    image.save(
        ICO_PATH,
        format="ICO",
        sizes=[(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (16, 16)],
    )

    print(f"Generated {PNG_PATH}")
    print(f"Generated {ICO_PATH}")


if __name__ == "__main__":
    main()
