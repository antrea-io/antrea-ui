// Copyright 2023 Antrea Authors.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

package e2e_helm

import (
	"testing"

	"github.com/gruntwork-io/terratest/modules/helm/v2"
	"github.com/gruntwork-io/terratest/modules/k8s/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	appsv1 "k8s.io/api/apps/v1"
	rbacv1 "k8s.io/api/rbac/v1"
)

func TestRenderSupportBundleSources(t *testing.T) {
	render := func(values map[string]string, template string) string {
		return helm.RenderTemplateContext(t, t.Context(), &helm.Options{
			KubectlOptions: k8s.NewKubectlOptions("", "", "ui"), SetValues: values,
		}, helmChartPath, "test", []string{"templates/" + template})
	}
	deployment := func(values map[string]string) appsv1.Deployment {
		var d appsv1.Deployment
		helm.UnmarshalK8SYaml(t, render(values, "deployment.yaml"), &d)
		return d
	}
	base := deployment(nil)
	checksum := base.Spec.Template.Annotations["checksum/backend-config"]
	require.Len(t, checksum, 64)
	assert.Equal(t, checksum, deployment(nil).Spec.Template.Annotations["checksum/backend-config"])
	values := map[string]string{
		"supportBundle.extraSources[0].name":                        "foo",
		"supportBundle.extraSources[0].https.url":                   "https://foo.sources.svc/api/v1",
		"supportBundle.extraSources[0].https.caConfigMap.name":      "foo-ca",
		"supportBundle.extraSources[0].https.caConfigMap.namespace": "sources",
	}
	d := deployment(values)
	assert.NotEqual(t, checksum, d.Spec.Template.Annotations["checksum/backend-config"])
	assert.Equal(t, d.Spec.Template.Annotations, deployment(values).Spec.Template.Annotations)
	for _, v := range d.Spec.Template.Spec.Volumes {
		assert.NotEqual(t, "supportbundle-ca-0", v.Name)
	}
	for _, c := range d.Spec.Template.Spec.Containers {
		for _, m := range c.VolumeMounts {
			assert.NotEqual(t, "supportbundle-ca-0", m.Name)
		}
	}
	conf := render(values, "configmaps.yaml")
	assert.Contains(t, conf, "namespace: sources")
	assert.Contains(t, conf, "key: ca.crt")
	assert.NotContains(t, conf, "caFile:")
	rbac := render(values, "supportbundle-sources-rolebindings.yaml")
	var roles []rbacv1.Role
	helm.UnmarshalK8SYamls(t, rbac, &roles, func(r rbacv1.Role) bool { return r.Kind == "Role" })
	require.Len(t, roles, 1)
	assert.Equal(t, "test-supportbundle-source-0-ca-reader", roles[0].Name)
	assert.Equal(t, "sources", roles[0].Namespace)
	assert.Equal(t, map[string]string{"app": "antrea-ui"}, roles[0].Labels)
	assert.Equal(t, []rbacv1.PolicyRule{{APIGroups: []string{""}, Resources: []string{"configmaps"}, ResourceNames: []string{"foo-ca"}, Verbs: []string{"get", "list", "watch"}}}, roles[0].Rules)
	var bindings []rbacv1.RoleBinding
	helm.UnmarshalK8SYamls(t, rbac, &bindings, func(r rbacv1.RoleBinding) bool { return r.Kind == "RoleBinding" })
	require.Len(t, bindings, 1)
	assert.Equal(t, roles[0].Name, bindings[0].Name)
	assert.Equal(t, "sources", bindings[0].Namespace)
	assert.Equal(t, rbacv1.RoleRef{APIGroup: "rbac.authorization.k8s.io", Kind: "Role", Name: roles[0].Name}, bindings[0].RoleRef)
	assert.Equal(t, []rbacv1.Subject{{Kind: "ServiceAccount", Name: "antrea-ui", Namespace: "ui"}}, bindings[0].Subjects)

	delete(values, "supportBundle.extraSources[0].https.caConfigMap.namespace")
	d = deployment(values)
	var found bool
	for _, v := range d.Spec.Template.Spec.Volumes {
		if v.Name == "supportbundle-ca-0" {
			found = true
			require.NotNil(t, v.ConfigMap)
			assert.Equal(t, "foo-ca", v.ConfigMap.Name)
			require.NotNil(t, v.ConfigMap.Optional)
			assert.True(t, *v.ConfigMap.Optional)
		}
	}
	require.True(t, found)
	found = false
	for _, c := range d.Spec.Template.Spec.Containers {
		for _, m := range c.VolumeMounts {
			if m.Name == "supportbundle-ca-0" {
				found = true
				assert.Equal(t, "/app/supportbundle-ca/0", m.MountPath)
				assert.True(t, m.ReadOnly)
			}
		}
	}
	require.True(t, found)
	assert.Contains(t, render(values, "configmaps.yaml"), "caFile: /app/supportbundle-ca/0/ca.crt")
	all := helm.RenderTemplateContext(t, t.Context(), &helm.Options{SetValues: values}, helmChartPath, "test", nil)
	assert.NotContains(t, all, "test-supportbundle-source-0-ca-reader")
}
