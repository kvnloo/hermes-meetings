"""Load the sibling media package under an isolated interpreter."""
import importlib.util
from pathlib import Path
import sys


def main():
    root = Path(__file__).resolve().parent
    spec = importlib.util.spec_from_file_location('hermes_meetings_media', root / '__init__.py',
                                                  submodule_search_locations=[str(root)])
    package = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = package
    spec.loader.exec_module(package)
    from hermes_meetings_media.bot import main as run
    run()


if __name__ == '__main__':
    main()
