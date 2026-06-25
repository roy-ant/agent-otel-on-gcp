terraform {
  required_version = ">= 1.6"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
}

data "google_project" "this" {
  project_id = var.project_id
}

# --- APIs ---------------------------------------------------------------

resource "google_project_service" "services" {
  for_each = toset([
    "compute.googleapis.com",
    "container.googleapis.com",
    "artifactregistry.googleapis.com",
    "cloudtrace.googleapis.com",
    "telemetry.googleapis.com",
    "monitoring.googleapis.com",
    "logging.googleapis.com",
    "iam.googleapis.com",
    "aiplatform.googleapis.com", # only used when CLAUDE_CODE_USE_VERTEX=1
  ])
  project            = var.project_id
  service            = each.key
  disable_on_destroy = false
}

# --- Artifact Registry -------------------------------------------------

resource "google_artifact_registry_repository" "images" {
  location      = var.region
  repository_id = var.artifact_repo
  format        = "DOCKER"
  description   = "Container images for the Claude agent OTel demo"
  depends_on    = [google_project_service.services]
}

# --- VPC ----------------------------------------------------------------
# Many org policies enforce compute.skipDefaultNetworkCreation, so we can't
# rely on a network named "default" existing. Create a dedicated VPC + subnet
# for the demo cluster; teardown.sh removes it with the rest.

resource "google_compute_network" "vpc" {
  name                    = "${var.cluster_name}-vpc"
  auto_create_subnetworks = false
  depends_on              = [google_project_service.services]
}

resource "google_compute_subnetwork" "subnet" {
  name                     = "${var.cluster_name}-subnet"
  network                  = google_compute_network.vpc.id
  region                   = var.region
  ip_cidr_range            = "10.10.0.0/20"
  private_ip_google_access = true
}

# --- GKE Autopilot -----------------------------------------------------
# Autopilot clusters have Workload Identity enabled by default, which is what
# the collector uses to authenticate to Cloud Trace/Monitoring/Logging.

resource "google_container_cluster" "autopilot" {
  name             = var.cluster_name
  location         = var.region
  enable_autopilot = true

  network    = google_compute_network.vpc.id
  subnetwork = google_compute_subnetwork.subnet.id

  # Autopilot is VPC-native; with an empty block GKE auto-allocates the
  # secondary ranges for pods and services on the subnet.
  ip_allocation_policy {}

  # Autopilot sets workload_identity_config automatically; we declare it so
  # the principal string in iam.tf is stable even if defaults change.
  workload_identity_config {
    workload_pool = "${var.project_id}.svc.id.goog"
  }

  deletion_protection = false
  depends_on          = [google_project_service.services]
}
