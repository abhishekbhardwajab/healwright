"""Runs around every scenario: clean-up steps, a picture of a failure, and closing the __WHAT__."""
import re
from pathlib import Path

from support.api import Api
from support.test_data import TestData
from support.ui import Ui


def before_scenario(context, scenario):
    context.data = TestData()
    context.ui = Ui()
    context.api = Api(context.ui, context.data)


def after_scenario(context, scenario):
    try:
        if scenario.status.has_failed():
            picture = context.ui.failure_picture()
            if picture:
                file = Path("reports", "failures", re.sub(r"\W+", "-", scenario.name).strip("-") + ".png")
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(picture)
                print(f"    Picture of the failure: {file}")
        context.ui.run_clean_up()
    finally:
        context.ui.close()
