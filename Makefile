.PHONY: help release-prepare release-check release

help:
	@echo 'make release-prepare VERSION=x.y.z   Update files for a release PR'
	@echo 'make release-check                   Preview the tag after merge'
	@echo 'make release                         Push the tag and trigger Release'

export VERSION
release-prepare release-check release:
	@node scripts/release.mjs $@
