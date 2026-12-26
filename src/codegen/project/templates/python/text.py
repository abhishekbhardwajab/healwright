"""Teaches behave what a quoted text in a sentence is: "..." with \\" for a quote inside it."""
import parse
from behave import register_type


@parse.with_pattern(r'"(?:[^"\\]|\\.)*"')
def quoted(text):
    return text[1:-1]


register_type(Text=quoted)
