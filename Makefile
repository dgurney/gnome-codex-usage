UUID = codex-usage@gurney.dev
ZIP = $(UUID).shell-extension.zip

.PHONY: pack install test test-live clean

pack:
	gnome-extensions pack --force --extra-source=usage.js --extra-source=format.js --extra-source=status.js .

install: pack
	gnome-extensions install --force $(ZIP)

test:
	TZ=UTC LC_ALL=C gjs -m tests/test.js

test-live: pack
	@runtime=$$(mktemp -d) && trap 'rm -rf "$$runtime"' EXIT && \
	XDG_RUNTIME_DIR="$$runtime" dbus-run-session -- gnome-shell-test-tool --headless --disable-animations \
		--extension "$(CURDIR)/$(ZIP)" "$(CURDIR)/tests/shell.js"

clean:
	rm -f $(ZIP)
