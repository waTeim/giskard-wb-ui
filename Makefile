# Giskard Workbench UI: build and run the container image.
#   make image                      build the image
#   make run [CONFIG=path/to/config.yaml]   run it on http://localhost:$(PORT)
#   make push helm-install REGISTRY=... [HOST=...]   deploy to the current kubectl context
#
# Variables come, in order of precedence, from the command line (make VAR=value), then
# $(CONFIG_MK) (default ./config.mk; make config.mk creates it from config.mk.example),
# then the environment, then the defaults below.

CONFIG_MK ?= config.mk
ifneq ($(wildcard $(CONFIG_MK)),)
include $(CONFIG_MK)
endif

CHART    ?= chart
IMAGE    ?= giskard-wb-ui
# Images are tagged with the chart's appVersion and with latest. Bump appVersion in
# chart/Chart.yaml for each release, so the cluster pulls the new image.
TAG      ?= $(shell sed -n 's/^appVersion:[[:space:]]*"\{0,1\}\([^"]*\)"\{0,1\}[[:space:]]*$$/\1/p' $(CHART)/Chart.yaml)
REGISTRY ?=
PORT     ?= 8080
DOCKER   ?= docker

# Server configuration file (see config.example.yaml), mounted as /etc/giskard-ui/config.yaml.
CONFIG ?= config.yaml
CONFIG_PATH := $(abspath $(CONFIG))
# Secrets (OIDC_CLIENT_SECRET, SESSION_SECRET) for make dev and make run. See env.example.
ENV_FILE ?= .env.local

REF := $(if $(REGISTRY),$(REGISTRY)/,)$(IMAGE)

.DEFAULT_GOAL := help
# Kubernetes (Helm). The cluster needs ingress-nginx and cert-manager.
RELEASE     ?= giskard-wb-ui
# Empty: the kubectl context's namespace.
NAMESPACE   ?=
NS_FLAG      = $(if $(NAMESPACE),--namespace $(NAMESPACE))
# Site values, used when the file exists (make values.yaml creates it from values.yaml.example).
VALUES_FILE ?= values.yaml
# Optional overrides of values.yaml: Ingress host and cert-manager ClusterIssuer.
HOST        ?=
ISSUER      ?=
# Extra helm flags, e.g. VALUES="-f prod-values.yaml".
VALUES      ?=
HELM        ?= helm
# make oidc-secret: where the client secret comes from (a file, or - for stdin; empty: prompt),
# and extra flags for bin/create-oidc-secret.py, e.g. OIDC_SECRET_ARGS="--context prod".
CLIENT_SECRET_FILE ?=
OIDC_SECRET_ARGS   ?=
# Python for bin/ scripts: .venv (make venv) when it exists.
PYTHON ?= $(if $(wildcard .venv/bin/python),.venv/bin/python,python3)

# Later flags win: values.yaml, then $(CONFIG) as the ConfigMap's config.yaml (when it exists),
# then the image this Makefile builds, then HOST / ISSUER, then $(VALUES).
HELM_ARGS = $(NS_FLAG) \
	$(if $(wildcard $(VALUES_FILE)),-f $(VALUES_FILE)) \
	$(if $(wildcard $(CONFIG_PATH)),--set-file configFile=$(CONFIG_PATH)) \
	--set image.repository=$(REF) --set image.tag=$(TAG) \
	$(if $(HOST),--set ingress.host=$(HOST)) \
	$(if $(ISSUER),--set ingress.tls.issuer.name=$(ISSUER)) \
	$(VALUES)

.PHONY: help install dev build typecheck test image run push clean \
	helm-lint helm-template helm-install helm-test helm-uninstall tag oidc-secret venv

help: ## List targets
	@grep -E '^[a-z.-]+:.*## ' $(MAKEFILE_LIST) | awk -F ':.*## ' '{printf "  %-15s %s\n", $$1, $$2}'

install: ## Install npm dependencies
	npm install

dev: install ## Run the server (:8080) and Vite (http://localhost:5173); reads $(CONFIG) and $(ENV_FILE)
	@test -f "$(CONFIG_PATH)" || { echo "Config file not found: $(CONFIG_PATH) (run make config.yaml, then edit it)"; exit 1; }
	@trap 'kill 0' INT TERM EXIT; \
	CONFIG_FILE="$(CONFIG_PATH)" PUBLIC_URL=http://localhost:5173 STATIC_DIR=dist npm run dev:server & \
	npm run dev

build: install ## Build static files into dist/
	npm run build

typecheck: install ## Type-check the SPA and the server
	npm run typecheck

test: install ## Run the server tests (mock identity provider; no network needed)
	npm test

image: ## Build the container image
	$(DOCKER) build --platform linux/amd64 -t $(REF):$(TAG) -t $(REF):latest .

run: image ## Run the image on http://localhost:$(PORT) with $(CONFIG) and the secrets in $(ENV_FILE)
	@test -f "$(CONFIG_PATH)" || { echo "Config file not found: $(CONFIG_PATH) (run make config.yaml, then edit it)"; exit 1; }
	@test -f "$(ENV_FILE)" || { echo "Secrets file not found: $(ENV_FILE) (copy env.example, then edit it)"; exit 1; }
	$(DOCKER) run --rm -p $(PORT):8080 --env-file "$(ENV_FILE)" \
		-e PUBLIC_URL=http://localhost:$(PORT) \
		-v "$(CONFIG_PATH)":/etc/giskard-ui/config.yaml:ro \
		$(REF):$(TAG)

config.mk: ## Create config.mk (Makefile variables) from config.mk.example
	cp config.mk.example $@

config.yaml: ## Create config.yaml from config.example.yaml
	cp config.example.yaml $@

values.yaml: ## Create values.yaml (Helm site values) from values.yaml.example
	cp values.yaml.example $@

push: image ## Push the image (set REGISTRY=registry.example.com/team)
	@test -n "$(REGISTRY)" || { echo "Set REGISTRY, e.g. make push REGISTRY=registry.example.com/team"; exit 1; }
	$(DOCKER) push $(REF):$(TAG)
	$(DOCKER) push $(REF):latest

tag: ## Print the image tag (the chart appVersion)
	@echo $(TAG)

helm-lint: ## Lint the chart and render it with the CI values (no cluster needed)
	$(HELM) lint $(CHART) --strict -f $(CHART)/ci/test-values.yaml
	$(HELM) template ci $(CHART) -f $(CHART)/ci/test-values.yaml > /dev/null
	$(HELM) lint $(CHART) --strict -f values.yaml.example
	@! $(HELM) template ci $(CHART) > /dev/null 2>&1 || { echo "Expected rendering without host/config to fail"; exit 1; }
	@echo "Chart OK"

venv: .venv/bin/python ## Create .venv with the Python packages for bin/ (the kubernetes client)

.venv/bin/python: requirements.txt
	python3 -m venv .venv
	.venv/bin/pip install -q -r requirements.txt
	@touch $@

oidc-secret: ## Create or update the OIDC Secret (CLIENT_SECRET_FILE, default: prompt); new session key
	$(PYTHON) bin/create-oidc-secret.py $(NS_FLAG) $(OIDC_SECRET_ARGS) $(if $(CLIENT_SECRET_FILE),-- $(CLIENT_SECRET_FILE))

helm-template: ## Render the manifests helm-install would apply
	$(HELM) template $(RELEASE) $(CHART) $(HELM_ARGS)

helm-install: ## Install or upgrade the release (set REGISTRY; push the image first)
	@test -n "$(TAG)" || { echo "Could not read appVersion from $(CHART)/Chart.yaml"; exit 1; }
	@test -n "$(REGISTRY)" || echo "Warning: REGISTRY is empty, so the cluster must already have image $(REF):$(TAG)"
	$(HELM) upgrade --install $(RELEASE) $(CHART) $(HELM_ARGS) \
		--wait --timeout 5m

helm-test: ## Run the chart's in-cluster tests against the release
	$(HELM) test $(RELEASE) $(NS_FLAG) --logs

helm-uninstall: ## Remove the release
	$(HELM) uninstall $(RELEASE) $(NS_FLAG)

clean: ## Remove build output and dependencies
	rm -rf dist dist-server node_modules .venv
