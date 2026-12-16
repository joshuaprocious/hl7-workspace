{{- define "workspace.name" -}}
{{- .Release.Name | trunc 47 | trimSuffix "-" -}}
{{- end -}}

{{- define "workspace.labels" -}}
app.kubernetes.io/name: hl7-workspace
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .role }}
{{- end -}}
