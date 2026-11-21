# All Go invocations go through ../scripts/go, which holds the machine-wide
# Go build lock (one compile at a time). Cross builds run sequentially.
GO       ?= ../scripts/go
VERSION  ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
COMMIT   ?= $(shell git rev-parse --short HEAD 2>/dev/null)
PKG      := github.com/devpatf/warrener/go/internal/version
LDFLAGS  := -s -w -X $(PKG).Version=$(VERSION) -X $(PKG).Commit=$(COMMIT)
PLATFORMS := linux/amd64 linux/arm64

.PHONY: build cross test vet clean golden

build:
	CGO_ENABLED=0 $(GO) build -trimpath -ldflags '$(LDFLAGS)' -o dist/wrn ./cmd/wrn

# Static binaries: dist/wrn-linux-amd64, dist/wrn-linux-arm64
cross:
	@for p in $(PLATFORMS); do \
		os=$${p%/*}; arch=$${p#*/}; \
		echo "building $$os/$$arch"; \
		CGO_ENABLED=0 GOOS=$$os GOARCH=$$arch $(GO) build -trimpath -ldflags '$(LDFLAGS)' \
			-o dist/wrn-$$os-$$arch ./cmd/wrn || exit 1; \
	done

test:
	$(GO) test ./...

vet:
	$(GO) vet ./...

golden:
	$(GO) test ./internal/nft/ -update

clean:
	rm -f dist/wrn dist/wrn-linux-*
