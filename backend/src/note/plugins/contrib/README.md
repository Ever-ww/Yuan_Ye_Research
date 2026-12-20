# 🧩 Contributed Plugins

Plugins in this folder are **not loaded**. The loader only looks at `.py` files
sitting directly in `plugins/`, so everything here stays inert until you install
it yourself.

These come from the community rather than the core project. They are lightly
reviewed, maintained by whoever contributed them, and not covered by the
project's own testing. Read one before you run it.

## Installing one

Copy the selected Python file from `backend/src/note/plugins/contrib/` into
`backend/src/note/plugins/`. Save your notes and restart Note in YY's plugin manager.

### Removing one

Delete it from `plugins/` and restart. To keep it installed but switch it off,
toggle it in Settings → Plugins.

## Contributing one

The rules are in [CONTRIBUTING.md](../../CONTRIBUTING.md). In short: one
self-contained file, no new dependencies, no core changes, and a docstring at
the top of the file that tells someone what they're installing.

```python
"""
Plugin Name
One line on what it does.

Trigger: how a user sets it off (a search prefix, a hook, an endpoint)
Install: cp plugins/contrib/my_plugin.py plugins/
Author:  @your-github-handle
Caveats: anything known to be rough
"""
```

That docstring is the documentation, and this folder's file listing is the index.
Nothing shared needs editing when a plugin is added, so two people can contribute
in the same week without stepping on each other.

For the hooks themselves — what's available, plugin context, plugin-owned routes —
see [documentation/PLUGINS.md](../../documentation/PLUGINS.md).
