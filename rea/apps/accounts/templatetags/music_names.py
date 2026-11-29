"""Template filters that say music the way a student reads it.

The exercise library names its keys the German way ("Cis-dur", "B-mol"), and
sessions recorded before the practice page translated them kept that name.
"""

import re

from django import template

register = template.Library()

_ROOTS = {
    "c": "C", "cis": "C♯", "ces": "C♭", "d": "D", "dis": "D♯", "des": "D♭",
    "e": "E", "eis": "E♯", "es": "E♭", "f": "F", "fis": "F♯", "fes": "F♭",
    "g": "G", "gis": "G♯", "ges": "G♭", "a": "A", "ais": "A♯", "as": "A♭",
    "h": "B", "his": "B♯", "b": "B♭",
}
_KEY = re.compile(r"^([A-Za-z]+)[-_ ](dur|mol)$", re.IGNORECASE)


@register.filter
def key_display(name):
    """'Cis-dur' -> 'C♯ major'; anything else is returned unchanged."""
    match = _KEY.match((name or "").strip())
    if not match or match.group(1).lower() not in _ROOTS:
        return name
    mode = "major" if match.group(2).lower() == "dur" else "minor"
    return f"{_ROOTS[match.group(1).lower()]} {mode}"
