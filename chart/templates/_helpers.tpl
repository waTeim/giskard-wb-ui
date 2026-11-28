{{/*
Expand the name of the chart.
*/}}
{{- define "giskard-wb-ui.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
We truncate at 63 chars because some Kubernetes name fields are limited to this (by the DNS naming spec).
If release name contains chart name it will be used as a full name.
*/}}
{{- define "giskard-wb-ui.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Create chart name and version as used by the chart label.
*/}}
{{- define "giskard-wb-ui.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "giskard-wb-ui.labels" -}}
helm.sh/chart: {{ include "giskard-wb-ui.chart" . }}
{{ include "giskard-wb-ui.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Selector labels
*/}}
{{- define "giskard-wb-ui.selectorLabels" -}}
app.kubernetes.io/name: {{ include "giskard-wb-ui.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
Create the name of the service account to use
*/}}
{{- define "giskard-wb-ui.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "giskard-wb-ui.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/*
Name of the ConfigMap holding config.yaml.
*/}}
{{- define "giskard-wb-ui.configMapName" -}}
{{- default (printf "%s-config" (include "giskard-wb-ui.fullname" .)) .Values.existingConfigMap }}
{{- end }}

{{/*
Public URL of the UI: config.publicUrl, else derived from the Ingress host.
*/}}
{{- define "giskard-wb-ui.publicUrl" -}}
{{- if .Values.ingress.enabled -}}
{{- printf "http%s://%s" (ternary "s" "" .Values.ingress.tls.enabled) .Values.ingress.host -}}
{{- end -}}
{{- end }}

{{/*
Contents of config.yaml: configFile if set, else the `config` map. Fails the render when a
required key is missing.
*/}}
{{- define "giskard-wb-ui.configYaml" -}}
{{- $text := .Values.configFile | default (toYaml .Values.config) }}
{{- $c := fromYaml $text }}
{{- if hasKey $c "Error" }}
{{- fail (printf "configFile is not valid YAML: %s" $c.Error) }}
{{- end }}
{{- $oidc := $c.oidc | default dict }}
{{- if not $c.apiBaseUrl }}{{ fail "config.apiBaseUrl is required (the API's public origin)" }}{{ end }}
{{- if not $oidc.issuer }}{{ fail "config.oidc.issuer is required" }}{{ end }}
{{- if not $oidc.clientId }}{{ fail "config.oidc.clientId is required" }}{{ end }}
{{- if not (or $c.publicUrl (and .Values.ingress.enabled .Values.ingress.host)) }}{{ fail "config.publicUrl is required when the Ingress is disabled" }}{{ end }}
{{- $text }}
{{- end }}

{{/*
TLS secret name.
*/}}
{{- define "giskard-wb-ui.tlsSecretName" -}}
{{- default (printf "%s-tls" (include "giskard-wb-ui.fullname" .)) .Values.ingress.tls.secretName }}
{{- end }}
