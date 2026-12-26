import calendar
import random
import re
import string
import time
import uuid
from datetime import datetime, timedelta

from support.settings import setting

NAME = re.compile(r"\$\{([^{}]+)\}")
LETTERS = string.ascii_lowercase
DIGITS = string.digits


class TestData:
    """The data of one scenario. Text in feature files can use ${names}: values
    from the "test data" table, values saved from an API answer, and made-up
    data such as ${fake.email}, ${unique} or ${date:+3d}. A made-up value stays
    the same for the whole scenario."""

    def __init__(self):
        self._values = {}
        self._made = {}

    def from_table(self, table):
        """The "test data" table. An environment variable TEST_NAME replaces the value of name."""
        for name, value in [table.headings, *[row.cells for row in table.rows]]:
            variable = "TEST_" + re.sub(r"\W+", "_", re.sub(r"([a-z])([A-Z])", r"\1_\2", name)).upper()
            self._values[name] = setting(variable, _unescape(value))

    def set(self, name, value):
        self._values[name] = value

    def text(self, written):
        """Text from a feature file: escapes (\\n, \\", \\u00e9) and ${names} filled in."""
        return self.resolve(_unescape(written))

    def resolve(self, text):
        """Fills in ${names}. A name nobody knows is left as it is."""
        def known(match):
            if match[1] in self._values:
                return NAME.sub(made, self._values[match[1]])
            return made(match)

        def made(match):
            value = self._make(match[1])
            return match[0] if value is None else value

        return NAME.sub(known, text)

    def secret(self, name):
        """A password or other secret: only ever read from the environment or the .env file."""
        value = setting(name)
        if value is None:
            raise AssertionError(f"The secret {name} is not set. Set the environment variable {name}, or add {name}=... to the .env file.")
        return value

    # ---- made-up data

    def _make(self, expression):
        if expression.startswith("secret."):
            return self.secret(expression[7:])
        if expression not in self._made:
            main, _, person = expression.partition("#")
            name, _, arg = main.partition(":")
            value = self._generate(name, arg, person)
            if value is None:
                return None
            self._made[expression] = value
        return self._made[expression]

    def _generate(self, name, arg, who):
        def person(part):
            return self._person(part, who)

        def between():
            low, high = [int(x) for x in arg.split(":")][:2] if ":" in arg else (0, 100)
            return str(random.randint(low, high))

        makers = {
            "unique": lambda: _random(8, LETTERS + DIGITS),
            "uuid": lambda: str(uuid.uuid4()),
            "timestamp": lambda: str(int(time.time() * 1000)),
            "date": lambda: _date(arg),
            "random.int": between,
            "random.digits": lambda: _random(int(arg or 6), DIGITS),
            "random.string": lambda: _random(int(arg or 8), LETTERS + DIGITS),
            "random.pick": lambda: random.choice(arg.split("|")),
            "fake.firstName": lambda: person("first"),
            "fake.lastName": lambda: person("last"),
            "fake.fullName": lambda: f"{person('first')} {person('last')}",
            "fake.email": lambda: f"{person('first')}.{person('last')}.{person('tag')}@example.com".lower(),
            "fake.username": lambda: f"{person('first')}_{person('tag')}".lower(),
            "fake.password": lambda: f"{_random(1, LETTERS.upper())}{_random(7, LETTERS)}{_random(3, DIGITS)}!",
            "fake.phone": lambda: f"+1 {_random(3, '23456789')}-555-01{_random(2, DIGITS)}",
            "fake.company": lambda: f"{_pick('Acme', 'Globex', 'Initech', 'Umbrella', 'Hooli')} {_pick('Ltd', 'Inc', 'GmbH', 'LLC')}",
            "fake.street": lambda: f"{_random(3, '123456789')} {_pick('Maple', 'Oak', 'Cedar', 'Lake', 'Hill')} {_pick('Street', 'Avenue', 'Road')}",
            "fake.city": lambda: _pick("Springfield", "Riverton", "Lakeside", "Fairview", "Greenville"),
            "fake.zip": lambda: _random(5, DIGITS),
            "fake.country": lambda: _pick("Canada", "India", "Germany", "Brazil", "Japan", "Kenya"),
            "fake.word": lambda: _pick("alpha", "bravo", "delta", "nova", "orbit", "pixel", "river"),
            "fake.sentence": lambda: f"The {_pick('quick', 'quiet', 'bright')} {_pick('river', 'orbit', 'pixel')} {_pick('moves', 'glows', 'waits')} today.",
            "fake.cardNumber": lambda: "4242424242424242",
        }
        return makers[name]() if name in makers else None

    def _person(self, part, who):
        """Name, email and user name of one #person belong together."""
        key = f"person.{part}#{who}"
        if key not in self._made:
            self._made[key] = {
                "first": lambda: _pick("Ava", "Liam", "Mia", "Noah", "Zoe", "Arjun", "Sofia", "Kenji", "Amara", "Omar"),
                "last": lambda: _pick("Smith", "Garcia", "Chen", "Patel", "Okafor", "Rossi", "Kim", "Novak", "Silva", "Brown"),
                "tag": lambda: _random(6, LETTERS + DIGITS),
            }[part]()
        return self._made[key]


def _unescape(text):
    plain = {"n": "\n", "r": "\r", "t": "\t"}
    text = re.sub(r'\\(u[0-9a-fA-F]{4}|[\\"nrt])', lambda m: chr(int(m[1][1:], 16)) if len(m[1]) > 1 else plain.get(m[1], m[1]), text)
    # Two \uXXXX in a row can be one character (an emoji).
    return text.encode("utf-16", "surrogatepass").decode("utf-16", "replace")


def _date(arg):
    offset, _, form = arg.partition(":")
    day = datetime.now()
    m = re.match(r"^\s*([+-]?\d+)\s*([dwmy]?)\s*$", offset)
    if m:
        n = int(m[1])
        if m[2] in ("m", "y"):
            months = day.year * 12 + day.month - 1 + n * (12 if m[2] == "y" else 1)
            year, month = months // 12, months % 12 + 1
            day = day.replace(year=year, month=month, day=min(day.day, calendar.monthrange(year, month)[1]))
        else:
            day += timedelta(days=n * (7 if m[2] == "w" else 1))
    out = form or "YYYY-MM-DD"
    for name, code in (("YYYY", "%Y"), ("MM", "%m"), ("DD", "%d"), ("HH", "%H"), ("mm", "%M")):
        out = out.replace(name, day.strftime(code))
    return out


def _random(length, letters):
    return "".join(random.choices(letters, k=length))


def _pick(*options):
    return random.choice(options)
