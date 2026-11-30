# Demo GIF

The README animation is rendered from a scene spec, never recorded from a
live session:

```bash
python scripts/make_demo_gif.py \
  --spec docs/demo/dpi-zoom.demo.json \
  --out docs/demo/dpi-zoom.gif
```

Validate without writing:

```bash
python scripts/make_demo_gif.py \
  --spec docs/demo/dpi-zoom.demo.json \
  --out docs/demo/dpi-zoom.gif --check-only
```

Needs `pip install pillow`; output budget 900 KB. CI re-renders the GIF from
the spec on Linux and fails if the committed bytes differ (`ci.yml`), so the
spec is the source of truth — edit `dpi-zoom.demo.json` and re-render, do not
hand-edit the GIF.

## Anonymisation rule

Every frame is generic demo content. The renderer refuses a spec that
contains a real path (`C:/Users/<name>`, `/home/<name>`, `/Users/<name>`),
an IP, a hostname, an internal ticket id, an employer name, or an employee
id — displays appear as `display-1` / `display-2`, values stay round numbers,
and the only prompt is `$ dpi-zoom status`. If a frame leaks, fix the spec;
never weaken the patterns in `scripts/make_demo_gif.py`.
