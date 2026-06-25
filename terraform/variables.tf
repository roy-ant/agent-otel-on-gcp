variable "project_id" {
  description = "GCP project ID"
  type        = string
}

variable "region" {
  description = "GCP region for the GKE cluster and Artifact Registry"
  type        = string
  default     = "us-central1"
}

variable "cluster_name" {
  description = "GKE Autopilot cluster name"
  type        = string
  default     = "agent-otel-demo"
}

variable "artifact_repo" {
  description = "Artifact Registry repository name (docker format)"
  type        = string
  default     = "agent-images"
}

variable "collector_namespace" {
  description = "Kubernetes namespace the OTel collector runs in (must match k8s/collector.yaml)"
  type        = string
  default     = "opentelemetry"
}

variable "collector_ksa" {
  description = "Kubernetes ServiceAccount the OTel collector runs as (must match k8s/collector.yaml)"
  type        = string
  default     = "opentelemetry-collector"
}

variable "agent_namespace" {
  description = "Kubernetes namespace the resume-agent runs in (must match k8s/agent.yaml)"
  type        = string
  default     = "default"
}

variable "agent_ksa" {
  description = "Kubernetes ServiceAccount the resume-agent runs as (must match k8s/agent.yaml)"
  type        = string
  default     = "resume-agent"
}
