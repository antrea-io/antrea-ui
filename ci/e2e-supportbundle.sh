#!/usr/bin/env bash
# Copyright 2026 Antrea Authors.
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

# Deploys the support bundle source that test/e2e/supportbundle_test.go collects from: one server
# (test/e2e/supportbundle-source) reached both ways a source can be,
#
#   - as an APIService (v1alpha1.supportbundle.e2e.antrea.io), which the supportbundle-plugin
#     installed by ci/e2e-plugins.sh declares as its apiServer source;
#   - directly over HTTPS, as an extra source configured through the chart values written by
#     configure-cluster, which trust the server's CA from a ConfigMap (https.caConfigMap).
#
# The server's CA is generated here and never leaves the machine.
#
# Usage (run from the repo root):
#   ci/e2e-supportbundle.sh build              # build the source's image
#   ci/e2e-supportbundle.sh configure-cluster  # run BEFORE installing Antrea UI
#   ci/e2e-supportbundle.sh values-file        # print the chart values file to install with
#   ci/e2e-supportbundle.sh publish-ca         # publish after observing the missing CA
#   ci/e2e-supportbundle.sh rotate-ca          # rotate the source certificate and mounted CA
#   ci/e2e-supportbundle.sh clean

set -eo pipefail

THIS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "${THIS_DIR}")"
source "${THIS_DIR}/e2e-lib.sh"

IMAGE="antrea/antrea-ui-e2e-supportbundle-source:latest"
# Fixed, so the subcommands can run as separate steps and still find each other's output.
WORK_DIR="/tmp/antrea-ui-e2e-supportbundle"
VALUES_FILE="${WORK_DIR}/values.yml"

NAMESPACE="antrea-ui-e2e-supportbundle"
NAME="supportbundle-source"
SERVICE_HOSTNAME="${NAME}.${NAMESPACE}.svc"
# Matches group and version in test/e2e/supportbundle-source/main.go, and the plugin manifest
# written by ci/e2e-plugins.sh.
GROUP="supportbundle.e2e.antrea.io"
VERSION="v1alpha1"
# Matches extraSourceName in test/e2e/supportbundle_test.go. The source's default
# --https-audience, supportbundle.ui.antrea.io/e2e-https, is derived from it.
EXTRA_SOURCE_NAME="e2e-https"
# The namespace Antrea UI is installed into, where the extra source's CA ConfigMap has to be (the
# backend Pod can only mount ConfigMaps from its own namespace). Overridable so this works against
# a non-default install.
RELEASE_NAMESPACE="${RELEASE_NAMESPACE:-kube-system}"
CA_CONFIGMAP="antrea-ui-e2e-supportbundle-ca"

function log() {
    echo "[e2e-supportbundle] $*"
}

function build() {
    docker build -t "${IMAGE}" -f "${ROOT_DIR}/test/e2e/supportbundle-source/Dockerfile" \
        --build-arg GO_VERSION="$(head -n 1 "${ROOT_DIR}/.go-version")" "${ROOT_DIR}"
}

function configure_cluster() {
    e2e_generate_ca_and_cert "${WORK_DIR}" "antrea-ui-e2e-supportbundle-ca" "${SERVICE_HOSTNAME}"

    log "Deploying ${NAME} in ${NAMESPACE}"
    kubectl create namespace "${NAMESPACE}"
    kubectl create secret tls "${NAME}-tls" --namespace "${NAMESPACE}" \
        --cert="${WORK_DIR}/tls.crt" --key="${WORK_DIR}/tls.key"

    local ca_bundle
    ca_bundle=$(base64 < "${WORK_DIR}/ca.crt" | tr -d '\n')

    kubectl apply -f - <<EOF
apiVersion: v1
kind: ServiceAccount
metadata:
  name: ${NAME}
  namespace: ${NAMESPACE}
---
# For the TokenReviews that authenticate requests to the HTTPS endpoint, and the
# SubjectAccessReviews that authorize them.
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: antrea-ui-e2e-${NAME}-auth-delegator
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: system:auth-delegator
subjects:
- kind: ServiceAccount
  name: ${NAME}
  namespace: ${NAMESPACE}
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${NAME}
  namespace: ${NAMESPACE}
spec:
  replicas: 1
  selector:
    matchLabels:
      app: ${NAME}
  template:
    metadata:
      labels:
        app: ${NAME}
    spec:
      serviceAccountName: ${NAME}
      containers:
      - name: ${NAME}
        image: ${IMAGE}
        imagePullPolicy: IfNotPresent
        ports:
        - containerPort: 8443
        readinessProbe:
          httpGet:
            path: /healthz
            port: 8443
            scheme: HTTPS
        volumeMounts:
        - name: tls
          mountPath: /etc/tls
          readOnly: true
      volumes:
      - name: tls
        secret:
          secretName: ${NAME}-tls
---
apiVersion: v1
kind: Service
metadata:
  name: ${NAME}
  namespace: ${NAMESPACE}
spec:
  selector:
    app: ${NAME}
  ports:
  - port: 443
    targetPort: 8443
---
apiVersion: apiregistration.k8s.io/v1
kind: APIService
metadata:
  name: ${VERSION}.${GROUP}
spec:
  group: ${GROUP}
  version: ${VERSION}
  groupPriorityMinimum: 100
  versionPriority: 100
  caBundle: ${ca_bundle}
  service:
    name: ${NAME}
    namespace: ${NAMESPACE}
    port: 443
---
# The apiServer source is called as antrea-ui-admin, whoever requests the bundle. As whoever
# deploys a plugin declaring a source must (here, supportbundle-plugin), grant it access through
# aggregation into the antrea-ui-admin ClusterRole (see docs/plugins.md).
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: antrea-ui-e2e-supportbundle-source
  labels:
    rbac.ui.antrea.io/aggregate-to-antrea-ui-admin: "true"
rules:
- apiGroups: ["${GROUP}"]
  resources: ["supportbundles"]
  verbs: ["create", "get", "delete"]
- apiGroups: ["${GROUP}"]
  resources: ["supportbundles/download"]
  verbs: ["get"]
EOF

    e2e_wait_for_apiservice "${NAMESPACE}" "${NAME}" "${VERSION}.${GROUP}"

    log "Writing ${VALUES_FILE}"
    {
        echo "supportBundle:"
        # Polling while the kubelet refreshes the CA must not exhaust the collection rate limit.
        echo "  maxBundlesPerHour: -1"
        echo "  extraSources:"
        echo "    - name: ${EXTRA_SOURCE_NAME}"
        echo "      https:"
        echo "        url: https://${SERVICE_HOSTNAME}/api/v1"
        echo "        caConfigMap:"
        echo "          name: ${CA_CONFIGMAP}"
    } > "${VALUES_FILE}"
}

# Keep the CA absent until the test has observed an isolated source failure.
function publish_ca() {
    log "Publishing the CA as ConfigMap ${CA_CONFIGMAP} in ${RELEASE_NAMESPACE}"
    kubectl create configmap "${CA_CONFIGMAP}" --namespace "${RELEASE_NAMESPACE}" \
        --from-file=ca.crt="${WORK_DIR}/ca.crt" \
        --dry-run=client -o yaml | kubectl apply -f - >/dev/null
}

function rotate_ca() {
    e2e_generate_ca_and_cert "${WORK_DIR}" "antrea-ui-e2e-supportbundle-ca" "${SERVICE_HOSTNAME}"
    kubectl create secret tls "${NAME}-tls" --namespace "${NAMESPACE}" \
        --cert="${WORK_DIR}/tls.crt" --key="${WORK_DIR}/tls.key" \
        --dry-run=client -o yaml | kubectl apply -f - >/dev/null
    local ca_bundle
    ca_bundle=$(base64 < "${WORK_DIR}/ca.crt" | tr -d '\n')
    kubectl patch apiservice "${VERSION}.${GROUP}" --type=merge \
        -p "{\"spec\":{\"caBundle\":\"${ca_bundle}\"}}"
    # The fixture server reads its certificate at startup. Only the source restarts.
    kubectl rollout restart --namespace "${NAMESPACE}" "deployment/${NAME}"
    e2e_wait_for_apiservice "${NAMESPACE}" "${NAME}" "${VERSION}.${GROUP}"
    publish_ca
}

function values_file() {
    echo "${VALUES_FILE}"
}

function clean() {
    log "Removing ${NAME} and its CA"
    kubectl delete apiservice "${VERSION}.${GROUP}" --ignore-not-found
    kubectl delete clusterrolebinding "antrea-ui-e2e-${NAME}-auth-delegator" --ignore-not-found
    kubectl delete clusterrole antrea-ui-e2e-supportbundle-source --ignore-not-found
    kubectl delete configmap "${CA_CONFIGMAP}" --namespace "${RELEASE_NAMESPACE}" --ignore-not-found
    kubectl delete namespace "${NAMESPACE}" --ignore-not-found
    rm -rf "${WORK_DIR}"
}

mkdir -p "${WORK_DIR}"

case "${1:-}" in
    build) build ;;
    configure-cluster) configure_cluster ;;
    values-file) values_file ;;
    publish-ca) publish_ca ;;
    rotate-ca) rotate_ca ;;
    clean) clean ;;
    *)
        echo "Usage: $0 {build|configure-cluster|values-file|publish-ca|rotate-ca|clean}" >&2
        exit 1
        ;;
esac
