"""Messages of the kit (spec §13.1 "Errors" and "No silent skips"). Standard library only."""


class SegmodelError(Exception):
    """A failure the user can act on; `cli.main` prints `segmodel <step>: <what> — <todo>` and exits 1."""

    def __init__(self, step, what, todo):
        super().__init__(f"segmodel {step}: {what} — {todo}")
        self.step, self.what, self.todo = step, what, todo


def info(step, msg):
    print(f"{step}: {msg}", flush=True)


def warn(step, msg):
    """A caveat that does not stop the step."""
    print(f"{step}: warning — {msg}", flush=True)


def skip(step, reason):
    """Every skip is logged with its reason; nothing is skipped silently."""
    print(f"{step}: skipped — {reason}", flush=True)
