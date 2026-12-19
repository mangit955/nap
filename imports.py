"""Points every importer at the module that now owns each moved name. Usage: python3 imports.py (repo root)."""
import re, subprocess

MOVES = [
    ("./schema.ts", "./schema-github.ts",
     {"githubConnectionStates", "githubDeliveries", "githubInstallations", "projectRepositories", "repositoryFeedback", "repositoryJobs"}),
    ("harbor-report.ts", "harbor-report-markdown.ts", {"renderReport", "renderAnswerLeaks"}),
]
files = subprocess.run(["git", "ls-files", "*.ts", "*.tsx"], capture_output=True, text=True, check=True).stdout.split()
changed = []
for path in files:
    text = open(path).read()
    new = text
    for old_mod, new_mod, names in MOVES:
        pat = re.compile(r'import (type )?\{([^}]*)\} from "((?:\.\.?/)(?:[\w./-]*/)?)' + re.escape(old_mod.lstrip("./")) + '";\n')
        def fix(m):
            is_type, body, prefix = m.group(1) or "", m.group(2), m.group(3)
            specs = [s.strip() for s in body.split(",") if s.strip()]
            bare = lambda s: s.replace("type ", "").split(" as ")[0].strip()
            moving = [s for s in specs if bare(s) in names]
            if not moving:
                return m.group(0)
            staying = [s for s in specs if bare(s) not in names]
            out = ""
            if staying:
                out += f'import {is_type}{{ {", ".join(staying)} }} from "{prefix}{old_mod.lstrip("./")}";\n'
            out += f'import {is_type}{{ {", ".join(moving)} }} from "{prefix}{new_mod.lstrip("./")}";\n'
            return out
        new = pat.sub(fix, new)
    if new != text:
        open(path, "w").write(new)
        changed.append(path)
print("\n".join(changed))
