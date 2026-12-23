"""Reads the API of installed Python packages from their files with `ast`. Never imports or runs a package.

Started by python.js as `python -I -S reader.py`, one JSON request on stdin, one JSON answer on stdout.
"""
import ast
import json
import operator
import os
import re
import sys
import types

MAX_FILE = 20 * 1024 * 1024
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
# What the import system gives every module.
MODULE_ATTRIBUTES = frozenset(dir(types.ModuleType("m"))) | {"__file__", "__cached__", "__builtins__", "__dict__"}
COMPILED = (".pyd", ".so", ".dylib")


class Module:
    def __init__(self, name, file, root, folder=None):
        self.name = name
        self.file = file        # None for a folder without __init__
        self.root = root        # the search folder it was found in
        self.folder = folder    # set for packages
        self.problem = None
        self.names = {}         # name -> list of bindings (kind, node, extra)
        self.stars = []         # modules in `from x import *`
        self.all = None
        self.promised = set()   # names in __all__ without any condition
        self.all_complete = True
        self.elsewhere = []     # (condition, Module) for code that does not run on this system or Python version
        self.registers = False  # does the file put modules into sys.modules
        self.dynamic = None     # why names may exist that the source does not show


class Reader:
    def __init__(self, paths, version=None):
        self.version = version  # (major, minor) of the Python the packages belong to; None when unknown
        self.paths = [p for p in dict.fromkeys(os.path.realpath(p) for p in paths) if os.path.isdir(p)]
        self.cache = {}
        self.folders = {}       # folder -> {entry name: is it a folder}
        self.owners = {}
        self.found = {}         # finished lookups
        self.conditions = {}    # id(node) -> ((test, truth), ...) it is defined under
        self.provisos = {}      # (module name, name) -> condition that must hold for the name to exist

    # ---------------------------------------------------------------- finding files

    def entries(self, folder):
        """Cached listing: asking for single files thousands of times is slow, above all on Windows."""
        if folder not in self.folders:
            try:
                with os.scandir(folder) as listing:
                    self.folders[folder] = {e.name: e.is_dir() for e in listing}
            except OSError:
                self.folders[folder] = {}
        return self.folders[folder]

    def inside(self, path, root):
        folder, name = os.path.split(path)
        if self.entries(folder).get(name) is not False:
            return None
        real = os.path.realpath(path)
        return real if real.startswith(root + os.sep) else None

    def find(self, name):
        """Module for a dotted name, or None when nothing is installed under it."""
        if name not in self.cache:
            self.cache[name] = None
            module = self.locate(name)
            self.cache[name] = module
            if module and module.file:
                self.parse(module)
        return self.cache[name]

    def locate(self, name):
        parts = name.split(".")
        if not all(p.isidentifier() for p in parts):
            return None
        namespace = None
        for stubs in (True, False):
            for root in self.paths:
                top = parts[0] + "-stubs" if stubs else parts[0]
                base = os.path.join(root, top, *parts[1:])
                is_folder = self.entries(os.path.dirname(base)).get(os.path.basename(base))
                for extension in (".pyi", ".py"):
                    init = is_folder and self.inside(os.path.join(base, "__init__" + extension), root)
                    if init:
                        return Module(name, init, root, base)
                    if stubs and len(parts) == 1:
                        continue
                    single = self.inside(base + extension, root)
                    if single:
                        return Module(name, single, root)
                binary = self.binary(base, root)
                if binary:
                    module = Module(name, None, root)
                    module.problem = "%s is compiled (%s) and has no .pyi stub" % (name, os.path.basename(binary))
                    return module
                if not stubs and namespace is None and is_folder and os.path.realpath(base).startswith(root + os.sep):
                    namespace = Module(name, None, root, base)
        if namespace:
            return namespace
        if name in sys.builtin_module_names:
            module = Module(name, None, "")
            module.problem = "%s is built into the interpreter; there is no source to read" % name
            return module
        return None

    def binary(self, base, root):
        folder, stem = os.path.split(base)
        for entry in self.entries(folder):
            if entry.split(".")[0] == stem and entry.endswith(COMPILED):
                return os.path.join(folder, entry)
        return None

    def submodules(self, module):
        if not module.folder:
            return []
        found = set()
        for entry, is_folder in self.entries(module.folder).items():
            stem = entry.split(".")[0]
            path = os.path.join(module.folder, entry)
            if stem.isidentifier() and stem != "__init__" and stem != "__pycache__":
                if entry.endswith((".py", ".pyi") + COMPILED) or (is_folder and entry == stem and any(f.endswith((".py", ".pyi")) for f in self.entries(path))):
                    found.add(stem)
        return sorted(found)

    # ---------------------------------------------------------------- reading one file

    def parse(self, module):
        try:
            if os.path.getsize(module.file) > MAX_FILE:
                raise ValueError("larger than 20 MB")
            with open(module.file, "rb") as handle:
                source = handle.read()
            tree = ast.parse(source)
        except (SyntaxError, ValueError, OSError, RecursionError) as error:
            module.problem = "cannot parse %s with Python %d.%d: %s" % (module.file, sys.version_info[0], sys.version_info[1], error)
            return
        self.body(module, tree.body)
        module.registers = bool(re.search(rb"\bmodules\s*(?:\[|\.(?:setdefault|update)\b)", source))
        if re.search(rb"\b(?:globals|exec|vars|setattr)\s*\(", source):  # walking every tree would double the time
            module.dynamic = module.dynamic or written_globals(tree)
        if "__getattr__" in module.names:
            node = module.names["__getattr__"][0][1]
            module.dynamic = "line %d: a module-level __getattr__ can provide more names" % node.lineno

    def body(self, module, statements, condition=()):
        def add(name, kind, node, extra=None):
            if condition:
                self.conditions[id(node)] = condition
            module.names.setdefault(name, []).append((kind, node, extra))

        for node in statements:
            if isinstance(node, FUNCTIONS):
                add(node.name, "function", node)
            elif isinstance(node, ast.ClassDef):
                add(node.name, "class", node)
                if any(ast.unparse(d).endswith("global_enum") for d in node.decorator_list):  # re.I, re.DOTALL
                    for part in node.body:
                        for target in part.targets if isinstance(part, ast.Assign) else []:
                            for name in self.targets(target):
                                add(name, "variable", part)
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    target = alias.name if alias.asname else alias.name.split(".")[0]
                    add(alias.asname or target, "import", node, (target, None))
            elif isinstance(node, ast.ImportFrom):
                source = self.absolute(module, node)
                for alias in node.names:
                    if alias.name == "*":
                        self.conditions[id(node)] = condition
                        module.stars.append((source, node))
                    else:
                        add(alias.asname or alias.name, "import", node, (source, alias.name))
            elif isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
                self.assignment(module, node, add, condition)
            elif isinstance(node, ast.Delete) and not condition:
                for target in node.targets:
                    module.names.pop(getattr(target, "id", None), None)
            elif type(node).__name__ == "TypeAlias":
                add(node.name.id, "variable", node)
            elif isinstance(node, (ast.If, ast.For, ast.While, ast.AsyncFor)):
                if isinstance(node, (ast.For, ast.AsyncFor)):
                    for name in self.targets(node.target):
                        add(name, "variable", node)
                test = ast.unparse(node.test) if isinstance(node, ast.If) else None
                truth = self.truth(node.test) if test else None
                if truth is not None:
                    self.body(module, node.body if truth else node.orelse, condition)
                    inactive = node.orelse if truth else node.body
                    if inactive:
                        other = Module(module.name, module.file, module.root, module.folder)
                        self.body(other, inactive)
                        module.elsewhere.append(("not (%s)" % test if truth else test, other))
                    continue
                self.body(module, node.body, condition + ((test, True),) if test else condition)
                self.body(module, node.orelse, condition + ((test, False),) if test else condition)
            elif isinstance(node, ast.With):
                self.body(module, node.body, condition)
            elif isinstance(node, ast.Try) or type(node).__name__ == "TryStar":
                for part in [node.body] + [h.body for h in node.handlers] + [node.orelse, node.finalbody]:
                    self.body(module, part, condition)
            elif isinstance(node, ast.Expr) and isinstance(node.value, ast.Call):
                self.all_call(module, node.value, condition)
                if any(isinstance(a, ast.Name) and a.id == "__name__" for a in node.value.args):  # IntEnum._convert_(..., __name__, ...)
                    module.dynamic = module.dynamic or "line %d: %s may add names to the module" % (node.lineno, ast.unparse(node.value.func))

    def truth(self, test):
        """True or False for tests of the platform and the Python version, None for all others."""
        if isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not):
            inner = self.truth(test.operand)
            return None if inner is None else not inner
        if isinstance(test, ast.BoolOp):
            parts = [self.truth(v) for v in test.values]
            decisive = isinstance(test.op, ast.Or)  # one True decides `or`, one False decides `and`
            return decisive if decisive in parts else None if None in parts else not decisive
        if isinstance(test, ast.Call) and isinstance(test.func, ast.Attribute) and test.func.attr == "startswith" and len(test.args) == 1:
            subject, values = self.known(test.func.value), literal(test.args[0])
            return subject.startswith(values) if isinstance(subject, str) and isinstance(values, (str, tuple)) else None
        if not isinstance(test, ast.Compare) or len(test.ops) != 1:
            return None
        left, right = self.known(test.left), literal(test.comparators[0])
        compare = COMPARE.get(type(test.ops[0]))
        if left is None or right is None or compare is None:
            return None
        if isinstance(left, tuple) and not (isinstance(right, tuple) and all(isinstance(n, int) for n in right[:2])):
            return None
        if isinstance(left, tuple) and len(right) > 2:
            if left == right[:2]:
                return None  # depends on the patch release
            right = right[:2]
        elif isinstance(left, tuple) and len(right) == 2 and left == right and isinstance(test.ops[0], (ast.Gt, ast.LtE, ast.Eq, ast.NotEq)):
            return isinstance(test.ops[0], (ast.Gt, ast.NotEq))  # (3, 12, 1) > (3, 12)
        try:
            return bool(compare(left, right))
        except TypeError:
            return None

    def known(self, node):
        text = ast.unparse(node).lstrip("_")
        return {"sys.platform": sys.platform, "os.name": os.name, "sys.version_info": self.version, "sys.version_info[:2]": self.version}.get(text)

    @staticmethod
    def targets(node):
        return [n.id for n in ast.walk(node) if isinstance(n, ast.Name)]

    def assignment(self, module, node, add, condition):
        targets = node.targets if isinstance(node, ast.Assign) else [node.target]
        for target in targets:
            if isinstance(target, ast.Name) and target.id == "__all__":
                if node.value is not None:
                    self.set_all(module, node.value, isinstance(node, ast.AugAssign), condition)
            elif isinstance(target, (ast.Name, ast.Tuple, ast.List, ast.Starred)):
                if isinstance(node, ast.AugAssign):
                    continue
                for name in self.targets(target):
                    add(name, "variable", node)
                if "__all__" in self.targets(target):  # __getattr__, __dir__, __all__ = lazy_loader.attach(...)
                    module.all_complete = False
                    module.dynamic = module.dynamic or "line %d: names come from %s" % (node.lineno, ast.unparse(node.value)[:60])

    def set_all(self, module, value, extend, condition):
        if not extend:
            module.all, module.all_complete = [], True
        module.all = module.all if module.all is not None else []
        parts = [value]
        while parts:
            part = parts.pop(0)
            if isinstance(part, ast.BinOp) and isinstance(part.op, ast.Add):
                parts[:0] = [part.left, part.right]
            elif isinstance(part, (ast.List, ast.Tuple, ast.Set)):
                for item in part.elts:
                    if isinstance(item, ast.Constant) and isinstance(item.value, str):
                        module.all.append(item.value)
                        if not condition:
                            module.promised.add(item.value)
                    else:
                        module.all_complete = False
            else:
                module.all_complete = False

    def all_call(self, module, call, condition):
        function = call.func
        if isinstance(function, ast.Attribute) and isinstance(function.value, ast.Name) and function.value.id == "__all__" and call.args:
            if function.attr == "extend":
                self.set_all(module, call.args[0], True, condition)
            elif function.attr == "append":
                self.set_all(module, ast.List(elts=[call.args[0]]), True, condition)

    @staticmethod
    def absolute(module, node):
        if not node.level:
            return node.module or ""
        package = module.name.split(".")
        up = node.level - (1 if module.folder else 0)
        if up > len(package):
            return ""
        base = package[: len(package) - up]
        return ".".join(base + ([node.module] if node.module else []))

    # ---------------------------------------------------------------- following names

    def lookup(self, module, name, seen=()):
        """('defs', [(kind, node, module)]) | ('module', Module) | ('missing', None) | ('unknown', reason)"""
        key = (module.name, name)
        if seen:
            return self.search(module, name, key, seen)
        if key not in self.found:
            self.found[key] = self.search(module, name, key, seen)
        return self.found[key]

    def search(self, module, name, key, seen):
        if key in seen:
            return "unknown", "%s imports itself in a circle" % name
        seen = seen + (key,)
        if module.problem:
            return "unknown", module.problem
        if module.name == "os" and name == "path":  # chosen by platform inside os.py
            return "module", self.find(os.path.__name__)
        bindings = module.names.get(name)
        if bindings:
            defs, first = [], None
            for kind, node, extra in bindings:
                if kind != "import":
                    defs.append((kind, node, module))
                    continue
                found = self.follow(module, extra, seen)
                if found[0] == "defs":
                    defs.extend(d for d in found[1] if d not in defs)
                elif first is None or (first[0] != "module" and found[0] == "module"):
                    first = found
            if defs or first[0] == "module":
                self.settle(module, name, bindings)
            if defs:
                return "defs", defs
            if first[0] == "missing":
                return "unknown", "%s:%d imports %s, which is not there" % (module.file, bindings[0][1].lineno, name)
            return first
        if name in MODULE_ATTRIBUTES or (name == "__path__" and module.folder) or (name == "__all__" and module.all is not None):
            return "defs", [("variable", ast.parse("%s: ..." % name).body[0], module)]
        reason = None
        for source, node in reversed(module.stars):
            target = self.find(source) if source else None
            if target is None:
                reason = reason or "%s:%d: from %s import *: not installed" % (module.file, node.lineno, source or "?")
                continue
            # The interpreter skips underscore names, unless __all__ lists them.
            if name.startswith("_") and name not in (target.all or []):
                continue
            state, value = self.lookup(target, name, seen)
            if state in ("defs", "module"):
                proviso = self.provisos.get((target.name, name)) or shown_condition(self.conditions.get(id(node), ()))
                if proviso and name not in module.promised:
                    self.provisos[key] = proviso
                return state, value
            if state == "unknown":
                reason = reason or value
        submodule = self.find(module.name + "." + name) if module.folder else None
        if submodule:
            return "module", submodule
        for condition, other in module.elsewhere:
            if name in other.names or any(self.lookup(target, name, seen)[0] != "missing" for target in (self.find(source) for source, _ in other.stars) if target):
                return "unknown", "%s: defined only if %s, which is not the case here" % (module.file, condition)
        if module.dynamic:
            return "unknown", "%s: %s" % (module.file, module.dynamic)
        if reason:
            return "unknown", reason
        if module.file is None:
            return "unknown", "%s is a namespace package; other distributions can add to it" % module.name
        return "missing", None

    def settle(self, module, name, bindings):
        """Records under which condition a name exists, unless some definition is always reached."""
        paths = [self.conditions.get(id(node), ()) for _, node, _ in bindings]
        sources = [self.provisos.get((extra[0], extra[1])) if kind == "import" else None for kind, _, extra in bindings]
        if name in module.promised or not any(paths) and not all(sources):
            return
        if covered(paths):
            if all(sources):
                self.provisos[(module.name, name)] = sources[0]
        elif not (module.dynamic and any(test.split(".")[-1] == "TYPE_CHECKING" for path in paths for test, _ in path)):  # __getattr__ provides it
            self.provisos[(module.name, name)] = " / ".join(dict.fromkeys(shown_condition(p) for p in paths))[:200]

    def item(self, module, name):
        """One name of a module, described for lists."""
        found = self.describe(name, *self.lookup(module, name))
        if (module.name, name) in self.provisos:
            found["condition"] = self.provisos[(module.name, name)]
        return found

    def resolve_module(self, name):
        """What `import name` would give, for every command: (state, value, outer module, part).

        state is module, missing, unknown, or absent when the top package is not installed. A name inside a module can be
        imported like a submodule only when the module registers it in sys.modules, as os does with os.path.
        """
        parts = name.split(".")
        module = self.find(parts[0])
        if module is None:
            return "absent", None, None, parts[0]
        for i, part in enumerate(parts[1:], 2):
            submodule = self.find(".".join(parts[:i]))
            if submodule:
                module = submodule
                continue
            state, value = self.lookup(module, part)
            if state == "module" and module.registers:
                module = value
            elif state == "unknown":
                return "unknown", value, module, part
            elif module.registers or state == "module":
                return "unknown", "%s.%s is not a file; it can be imported only if it is put into sys.modules" % (module.name, part), module, part
            else:
                return "missing", "%s has no submodule %s" % (module.name, part), module, part
        return "module", module, None, None

    def follow(self, module, extra, seen):
        source, name = extra
        if not source:
            return "unknown", "%s: relative import leaves the package" % module.file
        target = self.find(source)
        if target is module and name is not None and all(k == "import" for k, n, e in module.names.get(name, [])):
            submodule = self.find(source + "." + name)  # from . import utils
            if submodule:
                return "module", submodule
        if target is None:
            return "unknown", "%s imports from %s, which is not installed" % (module.file, source)
        return ("module", target) if name is None else self.lookup(target, name, seen)

    def public(self, module, seen=None):
        """Ordered public names and the problems that make the list incomplete."""
        seen = seen or set()
        if module.name in seen:
            return [], []
        seen.add(module.name)
        problems = [module.problem] if module.problem else []
        if module.dynamic:
            problems.append("%s: %s" % (module.file, module.dynamic))
        names = []
        if module.all:  # some generated stubs carry an empty __all__
            names.extend(module.all)
            if module.all_complete:
                return list(dict.fromkeys(names)), problems
            problems.append("%s: __all__ is partly computed" % module.file)
        top = module.name.split(".")[0]
        stub = (module.file or "").endswith(".pyi")
        for name, bindings in module.names.items():
            if name.startswith("_"):
                continue
            kind, node, extra = bindings[-1]
            if kind == "import":
                if extra[1] is None and not (stub and any(a.asname == a.name for a in node.names)):
                    continue
                same = extra[0].split(".")[0].lstrip("_") == top.lstrip("_")
                renamed = any(a.asname == name and a.name == name for a in node.names)
                if stub and not renamed or not stub and not same:
                    continue
            names.append(name)
        for source, node in module.stars:
            target = self.find(source) if source else None
            if target is None:
                problems.append("%s:%d: from %s import *: not installed" % (module.file, node.lineno, source or "?"))
                continue
            inner, inner_problems = self.public(target, seen)
            names.extend(n for n in inner if not n.startswith("_") or target.all)
            problems.extend(p for p in inner_problems if p not in problems)
        return list(dict.fromkeys(names)), problems

    # ---------------------------------------------------------------- describing

    def describe(self, name, state, value):
        if state == "module":
            return {"name": name, "kind": "module", "decls": [{"signature": "module " + value.name, "file": value.file or value.folder or "", "line": 1}], "doc": ""}
        if state != "defs":
            return {"name": name, "kind": "unknown", "decls": [], "doc": "", "problem": value or "listed but not found in the source"}
        kind, node, module = value[-1]
        documented = next((n for k, n, m in reversed(value) if k != "variable" and ast.get_docstring(n)), None)
        decls = [{"signature": signature(k, n, name), "file": m.file, "line": n.lineno} for k, n, m in value]
        unique = [d for i, d in enumerate(decls) if d not in decls[:i]]
        item = {"name": name, "kind": kind, "decls": unique, "doc": ast.get_docstring(documented) if documented else ""}
        if any(k != "variable" and deprecated(n) for k, n, m in value):
            item["deprecated"] = True
        return item

    def members(self, node, module, origin=None, seen=None):
        """Own and inherited members of a class: (list, problems)."""
        seen = seen if seen is not None else set()
        if (module.name, node.lineno) in seen:
            return [], []
        seen.add((module.name, node.lineno))
        found, problems = [], []

        def add(name, kind, statement, text=None):
            entry = {"name": name, "kind": kind, "signature": text or signature(kind, statement, name), "file": module.file, "line": statement.lineno}
            doc = ast.get_docstring(statement) if isinstance(statement, FUNCTIONS + (ast.ClassDef,)) else ""
            entry["doc"] = doc or ""
            if origin:
                entry["from"] = origin
            if isinstance(statement, FUNCTIONS) and deprecated(statement):
                entry["deprecated"] = True
            if entry not in found:
                found.append(entry)

        def walk(statements):
            for statement in statements:
                if isinstance(statement, FUNCTIONS):
                    decorators = [ast.unparse(d) for d in statement.decorator_list]
                    if any(d.endswith((".setter", ".deleter")) for d in decorators):
                        continue
                    is_property = any(d.split("(")[0].split(".")[-1] in ("property", "cached_property") for d in decorators)
                    add(statement.name, "property" if is_property else "method", statement, signature("function", statement, statement.name))
                    if statement.name == "__init__":
                        instance(statement)
                    if statement.name == "__getattr__":
                        problems.append("%s:%d: %s has __getattr__, so more attributes can exist" % (module.file, statement.lineno, node.name))
                elif isinstance(statement, ast.ClassDef):
                    add(statement.name, "class", statement)
                elif isinstance(statement, (ast.Assign, ast.AnnAssign)):
                    for target in statement.targets if isinstance(statement, ast.Assign) else [statement.target]:
                        for name in self.targets(target):
                            add(name, "attribute", statement, signature("variable", statement, name))
                elif isinstance(statement, ast.If) and self.truth(statement.test) is not None:
                    active, other = (statement.body, statement.orelse) if self.truth(statement.test) else (statement.orelse, statement.body)
                    walk(active)
                    if other:
                        problems.append("%s:%d: more members on other systems or versions, see `if %s`" % (module.file, statement.lineno, ast.unparse(statement.test)))
                elif isinstance(statement, (ast.If, ast.Try)):
                    walk(statement.body)
                    walk(statement.orelse)
                    for handler in getattr(statement, "handlers", []):
                        walk(handler.body)

        def instance(init):
            names = {e["name"] for e in found}
            owner = init.args.args[0].arg if init.args.args else None
            for part in ast.walk(init):
                if isinstance(part, (ast.Assign, ast.AnnAssign)):
                    for target in part.targets if isinstance(part, ast.Assign) else [part.target]:
                        if isinstance(target, ast.Attribute) and isinstance(target.value, ast.Name) and target.value.id == owner and target.attr not in names:
                            names.add(target.attr)
                            note = ": " + ast.unparse(part.annotation) if isinstance(part, ast.AnnAssign) else ""
                            add(target.attr, "attribute", part, "self.%s%s" % (target.attr, note))

        walk(node.body)
        for base in node.bases:
            text = ast.unparse(base)
            if text in ("object", "Generic", "Protocol") or text.startswith(("Generic[", "typing.Generic[", "Protocol[")):
                continue
            target = base.value if isinstance(base, ast.Subscript) else base
            state, value = self.dotted(module, ast.unparse(target))
            classes = [(n, m) for k, n, m in value if k == "class"] if state == "defs" else []
            if not classes:
                problems.append("%s:%d: also inherits from %s" % (module.file, node.lineno, text))
                continue
            inherited, more = self.members(classes[-1][0], classes[-1][1], origin or classes[-1][0].name, seen)
            own = {e["name"] for e in found}
            for entry in inherited:
                if entry["name"] not in own:
                    entry.setdefault("from", classes[-1][0].name)
                    found.append(entry)
            problems.extend(p for p in more if p not in problems)
        return found, problems

    def dotted(self, module, text):
        parts = text.split(".")
        if not all(p.isidentifier() for p in parts):
            return "unknown", text
        state, value = self.lookup(module, parts[0])
        for part in parts[1:]:
            if state != "module":
                return "unknown", text
            state, value = self.lookup(value, part)
        return state, value


COMPARE = {ast.Eq: operator.eq, ast.NotEq: operator.ne, ast.Lt: operator.lt, ast.LtE: operator.le, ast.Gt: operator.gt, ast.GtE: operator.ge,
           ast.In: lambda a, b: a in b, ast.NotIn: lambda a, b: a not in b}


def literal(node):
    try:
        return ast.literal_eval(node)
    except (ValueError, TypeError, SyntaxError, MemoryError, RecursionError):
        return None


def written_globals(tree):
    """Why names may exist that no statement defines: exec(), globals()[name] = ..., setattr(module, ...)."""
    reading = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Subscript) and isinstance(node.ctx, ast.Load):
            reading.add(id(node.value))
        elif isinstance(node, ast.Attribute) and node.attr in ("get", "items", "keys", "values", "copy"):
            reading.add(id(node.value))
        elif isinstance(node, ast.Compare):
            reading.update(id(c) for c in node.comparators)
    inner = {id(n) for f in ast.walk(tree) if isinstance(f, FUNCTIONS) for n in ast.walk(f)}
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Name):
            continue
        called = node.func.id
        if (called == "globals" and id(node) not in reading
                or called in ("exec", "vars") and id(node) not in reading and id(node) not in inner
                or called == "setattr" and node.args and "sys.modules" in ast.unparse(node.args[0])):
            return "line %d: names may be set with %s()" % (node.lineno, called)
    return None


def shown_condition(path):
    return " and ".join(test if truth else "not (%s)" % test for test, truth in path)


def covered(paths, depth=0):
    """Does one of the paths apply whatever the tests give? True for `if a: ... elif b: ... else: ...`."""
    if any(not path for path in paths):
        return True
    if not paths or depth > 12:
        return False
    first = paths[0][0][0]
    return all(covered([tuple(p for p in path if p[0] != first) for path in paths if (first, not truth) not in path], depth + 1) for truth in (True, False))


def deprecated(node):
    return any(re.search(r"\bdeprecated\b", ast.unparse(d).split("(")[0]) for d in getattr(node, "decorator_list", []))


def signature(kind, node, name):
    if isinstance(node, FUNCTIONS):
        shown = [ast.unparse(d) for d in node.decorator_list]
        shown = "".join("@%s " % d for d in shown if len(d) <= 60)
        returns = " -> " + ast.unparse(node.returns) if node.returns else ""
        return "%s%sdef %s(%s)%s" % (shown, "async " if isinstance(node, ast.AsyncFunctionDef) else "", node.name, ast.unparse(node.args), returns)
    if isinstance(node, ast.ClassDef):
        inner = [ast.unparse(b) for b in node.bases] + ["%s=%s" % (k.arg, ast.unparse(k.value)) if k.arg else "**" + ast.unparse(k.value) for k in node.keywords]
        shown = "".join("@%s " % ast.unparse(d) for d in node.decorator_list if len(ast.unparse(d)) <= 60)
        return "%sclass %s%s" % (shown, node.name, "(%s)" % ", ".join(inner) if inner else "")
    if isinstance(node, ast.AnnAssign):
        value = ast.unparse(node.value) if node.value is not None else ""
        return "%s: %s%s" % (name, ast.unparse(node.annotation), " = " + value if value and len(value) <= 60 else "")
    if isinstance(node, ast.Assign):
        value = ast.unparse(node.value)
        return "%s = %s" % (name, value if len(value) <= 80 else "...") if len(node.targets) == 1 and isinstance(node.targets[0], ast.Name) else name
    return name if isinstance(node, (ast.For, ast.AsyncFor)) else ast.unparse(node)[:200]


# -------------------------------------------------------------------- distributions

def normal(name):
    return re.sub(r"[-_.]+", "-", name).lower()


def distributions(paths):
    for root in paths:
        try:
            entries = os.listdir(root)
        except OSError:
            continue
        for entry in entries:
            match = re.match(r"(.+?)-([^-]+)\.dist-info$", entry)
            if match:
                yield root, os.path.join(root, entry), match.group(1), match.group(2)


def top_modules(folder):
    names = set()
    for file, first in (("top_level.txt", False), ("RECORD", True)):
        try:
            with open(os.path.join(folder, file), encoding="utf-8", errors="replace") as handle:
                for line in handle:
                    part = line.strip().split(",")[0].replace("\\", "/")
                    part = part.split("/")[0] if first else part
                    if first and part.endswith((".py", ".pyi") + COMPILED):
                        part = part.split(".")[0]
                    if part.isidentifier() and part != "__pycache__":
                        names.add(part)
        except OSError:
            continue
        if names:
            break
    return names


def distribution_of(reader, module):
    top = module.split(".")[0]
    if top not in reader.owners:
        reader.owners[top] = find_distribution(reader.paths, top)
    return reader.owners[top]


def find_distribution(paths, top):
    listed = list(distributions(paths))
    for root, folder, name, version in listed:
        if normal(name) == normal(top):
            return {"name": name, "version": version}
    for root, folder, name, version in listed:
        if top in top_modules(folder):
            return {"name": name, "version": version}
    return None


# -------------------------------------------------------------------- requests

def open_module(reader, name):
    """(module, None), or (None, why it cannot be opened). Also accepts the name of a distribution, such as pillow."""
    state, value, outer, part = reader.resolve_module(name)
    if state == "module":
        return value, None
    if state != "absent":
        return None, {"state": state, "reason": value}
    for root, folder, dist, version in distributions(reader.paths):
        if normal(dist) == normal(name):
            tops = sorted(t for t in top_modules(folder) if not t.startswith("_")) or sorted(top_modules(folder))
            if len(tops) == 1:
                return reader.find(tops[0]), None
            return None, {"hint": "%s %s is installed; import it as one of: %s" % (dist, version, ", ".join(tops) or "?")}
    return None, {}


def request_list(reader, request):
    module, why = open_module(reader, request["module"])
    if not module:
        return dict(why, found=False)
    names, problems = reader.public(module)
    items = [reader.item(module, n) for n in names]
    if request.get("deep"):
        for item, name in zip(items, names):
            state, value = reader.lookup(module, name)
            classes = [(n, m) for k, n, m in value if k == "class"] if state == "defs" else []
            if classes:
                item["members"] = [m for m in reader.members(*classes[-1])[0] if not m.get("from")]
    everything = list(module.names) if request.get("everything") else []
    return {"found": True, "module": module.name, "file": module.file or module.folder, "distribution": distribution_of(reader, module.name),
            "items": items, "problems": problems, "submodules": [s for s in reader.submodules(module) if not s.startswith("_")], "hidden": everything}


def request_show(reader, request):
    answer = request_list(reader, {"module": request["module"], "everything": True})
    if not answer["found"]:
        return answer
    module = open_module(reader, request["module"])[0]
    parts = request["symbol"].split(".")
    state, value = reader.lookup(module, parts[0])
    path = [parts[0]]
    proviso = reader.provisos.get((module.name, parts[0]))
    rest = parts[1:]
    while rest and state == "module":
        module = value
        state, value = reader.lookup(value, rest[0])
        proviso = proviso or reader.provisos.get((module.name, rest[0]))
        path.append(rest.pop(0))
    if state in ("missing", "unknown"):
        answer.update(state=state, reason=value, at=".".join(path), scope=module.name)
        if len(path) > 1:
            names, problems = reader.public(module)
            answer["items"] = [reader.item(module, n) for n in names]
        return answer
    item = reader.describe(path[-1], state, value)
    verdict = {"state": "found"}
    if proviso:  # the signature is known, whether the name exists here is not
        verdict = {"state": "unknown", "at": request["symbol"], "reason": "%s: defined only if %s" % (module.file, proviso)}
    if state == "module":
        names, problems = reader.public(value)
        item["members"] = [dict(name=d["name"], kind=d["kind"], doc=d["doc"], **(d["decls"][-1] if d["decls"] else {"signature": d["name"], "file": "", "line": 0}))
                           for d in (reader.item(value, n) for n in names)]
        item["problems"] = problems
    else:
        classes = [(n, m) for k, n, m in value if k == "class"]
        if classes:
            item["members"], item["problems"] = reader.members(*classes[-1])
            names = {m["name"] for m in item["members"]}
            if "__init__" not in names or all(m.get("from") for m in item["members"] if m["name"] == "__init__"):
                if any("dataclass" in ast.unparse(d) or ".define" in ast.unparse(d) or "attrs" in ast.unparse(d) for d in classes[-1][0].decorator_list):
                    item["note"] = "The constructor is generated from the fields by the decorator."
    if rest:
        if len(rest) == 1 and "members" in item:
            hits = [m for m in item["members"] if m["name"] == rest[0]]
            if hits:
                item = {"name": ".".join(path + rest), "kind": hits[-1]["kind"], "decls": [{k: h[k] for k in ("signature", "file", "line")} for h in hits],
                        "doc": hits[-1]["doc"], "from": hits[-1].get("from"), "deprecated": any(h.get("deprecated") for h in hits)}
                answer.update(verdict, item=item)
                return answer
            answer.update(state="unknown" if item.get("problems") else "missing", reason=(item.get("problems") or [None])[0], at=".".join(path + rest),
                          scope=".".join(path), members=[m["name"] for m in item["members"]])
            return answer
        answer.update(state="unknown", reason="%s is a %s; its attributes cannot be followed further without running code" % (".".join(path), item["kind"]), at=".".join(parts), scope=".".join(path))
        return answer
    item["name"] = ".".join(path)
    answer.update(verdict, item=item)
    return answer


def guarded(nodes):
    """Imports inside try/except ImportError are allowed to fail; those for type checkers never run."""
    skip = set()
    for node in nodes:
        if isinstance(node, ast.If) and ast.unparse(node.test).split(".")[-1] == "TYPE_CHECKING":
            for part in node.body:
                skip.update(id(n) for n in ast.walk(part))
        if isinstance(node, ast.Try) and any(h.type is None or re.search(r"ImportError|ModuleNotFoundError|AttributeError|Exception", ast.unparse(h.type)) for h in node.handlers):
            for part in node.body + [s for h in node.handlers for s in h.body]:
                skip.update(id(n) for n in ast.walk(part))
    return skip


def request_check(reader, request):
    return {"files": [check_file(reader, f) for f in request["files"]]}


def check_file(reader, request):
    try:
        tree = ast.parse(request["text"])
    except (SyntaxError, ValueError, RecursionError) as error:
        return {"error": "cannot parse: %s" % error}
    findings, unknown, absent, local, count = [], [], set(), set(), {"checked": 0, "found": 0}
    nodes = list(ast.walk(tree))
    skip = guarded(nodes)
    ignored = {i + 1 for i, line in enumerate(request["text"].splitlines()) if "realapi: ignore" in line}
    own = set(request.get("own", [])) - set(sys.builtin_module_names)  # those are found before any file
    bound = {}

    def decide(module, name, node, state, reason, candidates=None):
        """Every name that is looked up ends here, as exactly one of: found, a finding, unknown."""
        if node.lineno in ignored:
            return
        count["checked"] += 1
        if state == "missing":
            names = candidates if candidates is not None else reader.public(module)[0] + reader.submodules(module)
            findings.append({"line": node.lineno, "column": node.col_offset + 1, "module": module.name, "name": name, "file": module.file or module.folder,
                             "candidates": names, "distribution": distribution_of(reader, module.name)})
        elif state == "unknown":
            unknown.append({"line": node.lineno, "module": module.name, "name": name, "reason": reason})
        else:
            count["found"] += 1

    def judge(module, name, node):
        state, value = reader.lookup(module, name)
        proviso = reader.provisos.get((module.name, name))
        if proviso:
            decide(module, name, node, "unknown", "%s: defined only if %s" % (module.file, proviso))
        else:
            decide(module, name, node, state, value)
        return state, value

    def resolve(name, node):
        """The module behind an import statement, or None after recording why there is none."""
        if name.split(".")[0] in own:
            local.add(name.split(".")[0])
            return None
        state, value, outer, part = reader.resolve_module(name)
        if state == "absent":
            absent.add(part)
        elif state != "module":
            decide(outer, part, node, state, value, reader.submodules(outer))
        elif "." in name:
            count["checked"] += node.lineno not in ignored
            count["found"] += node.lineno not in ignored
        return value if state == "module" else None

    for node in nodes:
        if id(node) in skip:
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                for alias in node.names:
                    bound.setdefault(alias.asname or alias.name.split(".")[0], []).append(None)
            continue
        if isinstance(node, ast.ImportFrom) and not node.level:
            module = resolve(node.module, node)
            for alias in node.names:
                state = value = None
                if module is not None and alias.name != "*":
                    state, value = judge(module, alias.name, node)
                bound.setdefault(alias.asname or alias.name, []).append(value if state == "module" else None)
        elif isinstance(node, ast.Import):
            for alias in node.names:
                module = resolve(alias.name, node)
                top = alias.name.split(".")[0]
                if module is not None and not alias.asname:
                    module = reader.find(top)
                bound.setdefault(alias.asname or top, []).append(module)
    # A name that is bound in any other way may be something else by the time it is used.
    for node in nodes:
        other = None
        if isinstance(node, ast.Name) and not isinstance(node.ctx, ast.Load):
            other = node.id
        elif isinstance(node, ast.arg):
            other = node.arg
        elif isinstance(node, FUNCTIONS + (ast.ClassDef,)):
            other = node.name
        elif isinstance(node, ast.ExceptHandler):
            other = node.name
        elif type(node).__name__ in ("MatchAs", "MatchStar"):
            other = node.name
        if other in bound:
            bound[other].append(None)
    inner = set()
    for node in nodes:
        if not isinstance(node, ast.Attribute) or id(node) in inner or id(node) in skip or not isinstance(node.ctx, ast.Load):
            continue
        chain = [node]
        while isinstance(chain[-1].value, ast.Attribute):
            chain.append(chain[-1].value)
        inner.update(id(c) for c in chain)
        base = chain[-1].value
        modules = bound.get(base.id) if isinstance(base, ast.Name) else None
        if not modules or any(m is None for m in modules) or len({m.name for m in modules}) > 1:
            continue
        module = modules[0]
        for part in reversed(chain):
            state, value = judge(module, part.attr, part)
            if state != "module":
                break
            module = value
    findings.sort(key=lambda f: (f["line"], f["column"]))
    return {"findings": findings, "unknown": unknown, "checked": count["checked"], "found": count["found"], "notInstalled": sorted(absent), "projectModules": sorted(local)}


def main():
    sys.setrecursionlimit(5000)
    request = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    version = request.get("version", "")  # None: the environment does not say; missing: the Python that runs this
    reader = Reader(request["paths"], sys.version_info[:2] if version == "" else version and tuple(version))
    handlers = {"list": request_list, "show": request_show, "check": request_check}
    if request["op"] == "batch":
        answer = {"answers": [handlers[r["op"]](reader, r) for r in request["requests"]]}
    else:
        answer = handlers[request["op"]](reader, request)
    sys.stdout.buffer.write(json.dumps(answer).encode("utf-8"))


if __name__ == "__main__":
    main()
