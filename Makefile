GO                 ?= go
# read Go version from .go-version file
GO_VERSION         := $(shell head -n 1 .go-version)
LDFLAGS            :=
GOFLAGS            :=
BINDIR := $(CURDIR)/bin
# version should match github.com/golang/mock version in go.mod
GOMOCK_VERSION := $(shell grep '^\s*github.com\/golang\/mock\sv\S*$$' go.mod | awk '{print $$2}')
GOMOCK_BINDIR  := .mockgen-bin
GOMOCK_BIN     := $(GOMOCK_BINDIR)/$(GOMOCK_VERSION)/mockgen
GOLANGCI_LINT_VERSION := v2.14.0
GOLANGCI_LINT_BINDIR  := .golangci-bin
GOLANGCI_LINT_BIN     := $(GOLANGCI_LINT_BINDIR)/$(GOLANGCI_LINT_VERSION)/golangci-lint
# The protobuf toolchain versions are defined once, in hack/update-flowpb.sh, which checks them.
FLOWPB_SCRIPT := hack/update-flowpb.sh
flowpb_version = $(shell sed -n 's/^$(1)="\(.*\)"$$/\1/p' $(FLOWPB_SCRIPT))
PROTOC_VERSION := $(call flowpb_version,PROTOC_VERSION)
PROTOC_GEN_GO_VERSION := $(call flowpb_version,PROTOC_GEN_GO_VERSION)
PROTOC_GEN_GO_GRPC_VERSION := v$(call flowpb_version,PROTOC_GEN_GO_GRPC_VERSION)
FLOWPB_BINDIR := .flowpb-bin
FLOWPB_TOOLS  := $(FLOWPB_BINDIR)/protoc-$(PROTOC_VERSION)_gen-go-$(PROTOC_GEN_GO_VERSION)_gen-go-grpc-$(PROTOC_GEN_GO_GRPC_VERSION)
FLOWPB_TOOLS_DONE := $(FLOWPB_TOOLS)/.installed

all: build

include versioning.mk
VERSION_LDFLAGS = -X antrea.io/antrea-ui/pkg/version.Version=$(VERSION)
VERSION_LDFLAGS += -X antrea.io/antrea-ui/pkg/version.GitSHA=$(GIT_SHA)
VERSION_LDFLAGS += -X antrea.io/antrea-ui/pkg/version.GitTreeState=$(GIT_TREE_STATE)
VERSION_LDFLAGS += -X antrea.io/antrea-ui/pkg/version.ReleaseStatus=$(RELEASE_STATUS)
LDFLAGS += $(VERSION_LDFLAGS)

.PHONY: bin
bin:
	GOBIN=$(BINDIR) $(GO) install $(GOFLAGS) -ldflags '-s -w $(LDFLAGS)' antrea.io/antrea-ui/...

.PHONY: test
test:
	$(GO) test -race -v ./pkg/... ./test/benchmark/...
	bash hack/test/update-flowpb-test.sh

# code linting
$(GOLANGCI_LINT_BIN):
	@echo "===> Installing Golangci-lint <==="
	@rm -rf $(GOLANGCI_LINT_BINDIR)/* # delete old versions
	@curl -sSfL https://raw.githubusercontent.com/golangci/golangci-lint/$(GOLANGCI_LINT_VERSION)/install.sh | sh -s -- -b $(GOLANGCI_LINT_BINDIR)/$(GOLANGCI_LINT_VERSION) $(GOLANGCI_LINT_VERSION)

.PHONY: golangci
golangci: $(GOLANGCI_LINT_BIN)
	@echo "===> Running golangci <==="
	@GOOS=linux $(GOLANGCI_LINT_BIN) run -c .golangci.yml

.PHONY: golangci-fix
golangci-fix: $(GOLANGCI_LINT_BIN)
	@echo "===> Running golangci-fix <==="
	@GOOS=linux $(GOLANGCI_LINT_BIN) run -c .golangci.yml --fix

# mocks
$(GOMOCK_BIN):
	@echo "===> Installing mockgen <==="
	@rm -rf $(GOMOCK_BINDIR)/* # delete old versions
	GOBIN=$(CURDIR)/$(GOMOCK_BINDIR)/$(GOMOCK_VERSION) $(GO) install github.com/golang/mock/mockgen@$(GOMOCK_VERSION)

.PHONY: generate
generate: $(GOMOCK_BIN)
	PATH=$(CURDIR)/$(GOMOCK_BINDIR)/$(GOMOCK_VERSION):$$PATH MOCKGEN_COPYRIGHT_FILE=$(CURDIR)/hack/boilerplate/license_header.raw.txt $(GO) generate antrea.io/antrea-ui/...


# protobuf bindings (pkg/flowpb). The toolchain goes in a versioned directory, with the same layout
# as the protoc release zip (bin/ and include/, which holds google/protobuf/timestamp.proto) plus
# the two Go plugins in bin/. The formatting of the doc comments the plugins generate may depend on
# the Go version that built them, so the target warns when it is not the one in .go-version. The
# plugins are built outside any module, so that Go is not necessarily the one that builds this repo.
$(FLOWPB_TOOLS_DONE):
	@echo "===> Installing the protobuf toolchain <==="
	@command -v curl >/dev/null && command -v unzip >/dev/null || { echo "curl and unzip are required to install protoc" >&2; exit 1; }
	@rm -rf $(FLOWPB_BINDIR)/* # delete old versions
	@mkdir -p $(FLOWPB_TOOLS)
	@set -eu; \
	case "$$(uname -s)" in Darwin) os=osx ;; Linux) os=linux ;; *) echo "Unsupported OS: $$(uname -s)" >&2; exit 1 ;; esac; \
	case "$$(uname -m)" in x86_64|amd64) arch=x86_64 ;; aarch64|arm64) arch=aarch_64 ;; *) echo "Unsupported architecture: $$(uname -m)" >&2; exit 1 ;; esac; \
	zip=$(FLOWPB_TOOLS)/protoc.zip; \
	curl -sSfL https://github.com/protocolbuffers/protobuf/releases/download/v$(PROTOC_VERSION)/protoc-$(PROTOC_VERSION)-$$os-$$arch.zip -o $$zip; \
	unzip -q $$zip -d $(FLOWPB_TOOLS) bin/protoc 'include/*'; \
	rm -f $$zip
	GOBIN=$(CURDIR)/$(FLOWPB_TOOLS)/bin $(GO) install google.golang.org/protobuf/cmd/protoc-gen-go@$(PROTOC_GEN_GO_VERSION)
	GOBIN=$(CURDIR)/$(FLOWPB_TOOLS)/bin $(GO) install google.golang.org/grpc/cmd/protoc-gen-go-grpc@$(PROTOC_GEN_GO_GRPC_VERSION)
	@for plugin in protoc-gen-go protoc-gen-go-grpc; do \
		built=$$($(GO) version $(FLOWPB_TOOLS)/bin/$$plugin | awk '{print $$2}'); \
		case "$$built" in go$(GO_VERSION)|go$(GO_VERSION).*) ;; *) echo "warning: $$plugin was built with $$built, CI uses Go $(GO_VERSION) (.go-version); the doc comments it generates may differ" >&2 ;; esac; \
	done
	@touch $@

# Regenerates pkg/flowpb with the pinned toolchain first on PATH. Pass FLOWPB_REF=<antrea-commit-sha>
# to move to another upstream revision, and ANTREA_DIR=<antrea checkout> to read the protos from git.
FLOWPB_REF ?=

.PHONY: update-flowpb
update-flowpb: $(FLOWPB_TOOLS_DONE)
	PATH=$(CURDIR)/$(FLOWPB_TOOLS)/bin:$$PATH $(FLOWPB_SCRIPT) $(FLOWPB_REF)

.PHONY: clean
clean:
	rm -rf bin
	rm -rf $(GOLANGCI_LINT_BINDIR)
	rm -rf $(GOMOCK_BINDIR)
	rm -rf $(FLOWPB_BINDIR)

NPM_REGISTRY ?=

.PHONY: build-frontend
build-frontend:
	docker build --pull -t antrea/antrea-ui-frontend:$(DOCKER_IMG_VERSION) -f build/frontend.dockerfile --build-arg GO_VERSION=$(GO_VERSION) --build-arg ANTREA_UI_VERSION=$(VERSION) $(if $(NPM_REGISTRY),--build-arg NPM_REGISTRY=$(NPM_REGISTRY)) .
	docker tag antrea/antrea-ui-frontend:$(DOCKER_IMG_VERSION) antrea/antrea-ui-frontend

.PHONY: build-backend
build-backend:
	docker build --pull -t antrea/antrea-ui-backend:$(DOCKER_IMG_VERSION) -f build/backend.dockerfile --build-arg GO_VERSION=$(GO_VERSION) .
	docker tag antrea/antrea-ui-backend:$(DOCKER_IMG_VERSION) antrea/antrea-ui-backend

.PHONY: build
build: build-frontend build-backend

.PHONY: check-copyright
check-copyright:
	@GO=$(GO) $(CURDIR)/hack/add-license.sh

.PHONY: add-copyright
add-copyright:
	@GO=$(GO) $(CURDIR)/hack/add-license.sh --add
