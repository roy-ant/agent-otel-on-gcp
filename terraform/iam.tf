# Workload Identity Federation for GKE: bind the collector's Kubernetes
# ServiceAccount directly to the project-level IAM roles it needs to write
# telemetry. No separate GCP service account is required — Autopilot's
# workload identity pool lets us reference the KSA as an IAM principal.
#
# Ref: https://cloud.google.com/stackdriver/docs/instrumentation/opentelemetry-collector-gke

locals {
  wi_pool             = "projects/${data.google_project.this.number}/locations/global/workloadIdentityPools/${var.project_id}.svc.id.goog"
  collector_principal = "principal://iam.googleapis.com/${local.wi_pool}/subject/ns/${var.collector_namespace}/sa/${var.collector_ksa}"
  agent_principal     = "principal://iam.googleapis.com/${local.wi_pool}/subject/ns/${var.agent_namespace}/sa/${var.agent_ksa}"
}

resource "google_project_iam_member" "collector" {
  for_each = toset([
    "roles/telemetry.tracesWriter", # OTLP traces via telemetry.googleapis.com
    "roles/cloudtrace.agent",       # legacy Trace API (kept for completeness)
    "roles/monitoring.metricWriter",
    "roles/logging.logWriter",
  ])
  project = var.project_id
  role    = each.key
  member  = local.collector_principal
  # The WI pool (PROJECT_ID.svc.id.goog) is created with the cluster.
  depends_on = [google_container_cluster.autopilot]
}

# Grants the resume-agent pod permission to call Claude on Vertex AI via
# Application Default Credentials. Only exercised when CLAUDE_CODE_USE_VERTEX=1
# (see k8s/agent.yaml); harmless otherwise.
resource "google_project_iam_member" "agent_vertex" {
  project    = var.project_id
  role       = "roles/aiplatform.user"
  member     = local.agent_principal
  depends_on = [google_container_cluster.autopilot]
}
