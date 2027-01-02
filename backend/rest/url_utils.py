"""Shared helpers for building traceroot UI links.

The backend owns the UI URL shape so API clients (e.g. the CLI) never need to
know the frontend route layout or a second host — they receive ready-to-use
links. This is a feature-neutral utility: `whoami` and the public traces
list/get endpoints all build their `trace_url` / `ui_base_url` through here.
"""

from urllib.parse import quote, urlencode


def build_trace_url(ui_base_url: str, project_id: str, trace_id: str) -> str:
    """Build the UI link to a single trace's detail view.

    Shape: ``{ui_base_url}/projects/{project_id}/traces?traceId={trace_id}``
    (matches the frontend route, which selects the trace via the ``traceId``
    query param).

    ``ui_base_url`` is the absolute UI base (scheme + host, optionally with a
    path prefix; no query or fragment) — typically ``settings.traceroot_ui_url``.
    Passing it in keeps this helper pure and free of any credential material.
    ``project_id`` is encoded as a single path segment and ``trace_id`` as a
    query value, so reserved characters in them can't break the resulting URL.
    """
    base = ui_base_url.rstrip("/")
    project_segment = quote(project_id, safe="")
    query = urlencode({"traceId": trace_id})
    return f"{base}/projects/{project_segment}/traces?{query}"


def build_project_url(ui_base_url: str, project_id: str) -> str:
    """Build the UI link to a project's home page.

    Shape: ``{ui_base_url}/projects/{project_id}/home``, with ``project_id``
    encoded as a single path segment, as in ``build_trace_url``.
    """
    base = ui_base_url.rstrip("/")
    return f"{base}/projects/{quote(project_id, safe='')}/home"


def build_dataset_url(ui_base_url: str, project_id: str, dataset_row_id: str) -> str:
    """Build the UI link to one evaluation dataset's page.

    The page loads a dataset by its row id, not by the client dataset id the
    public datasets API reports, so callers pass the row id.

    Args:
        ui_base_url (str): The public UI base URL, including any path prefix.
        project_id (str): The project ID to encode as a single path segment.
        dataset_row_id (str): The dataset's row ID to encode as a single path segment.

    Returns:
        str: The absolute URL of ``/projects/{project_id}/datasets/{dataset_row_id}``.
    """
    base = ui_base_url.rstrip("/")
    project_segment = quote(project_id, safe="")
    return f"{base}/projects/{project_segment}/datasets/{quote(dataset_row_id, safe='')}"


def build_workspace_integrations_url(ui_base_url: str, workspace_id: str) -> str:
    """Build the UI link to a workspace's Integrations settings.

    Args:
        ui_base_url (str): The public UI base URL, including any path prefix.
        workspace_id (str): The workspace ID to encode as a single path segment.

    Returns:
        str: The absolute URL of the workspace's Integrations page.
    """
    base = ui_base_url.rstrip("/")
    workspace_segment = quote(workspace_id, safe="")
    return f"{base}/workspaces/{workspace_segment}/settings/integrations"
