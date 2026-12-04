.PHONY: test doctor serve docker-build rootfs k8s-apply

IMAGE ?= unkernel-sandbox:latest
PORT ?= 8080
BACKEND ?= auto

test:
	npm test

doctor:
	node ./bin/unkernel-sandbox.js doctor

serve:
	node ./bin/unkernel-sandbox.js serve --port $(PORT) --backend $(BACKEND)

docker-build:
	docker build -t $(IMAGE) .

rootfs:
	@echo "Usage: ./scripts/build-rootfs.sh <dockerfile-dir> <output.ext4|output.erofs>"
	@./scripts/build-rootfs.sh --help || true

k8s-apply:
	kubectl apply -f deploy/k8s/deployment.yaml -f deploy/k8s/service.yaml
