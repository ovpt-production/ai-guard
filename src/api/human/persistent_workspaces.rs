//! Authenticated human dashboard routes for Mode 2 Persistent Unleash Workspaces (Mandat 41 / UX-23):
//! - `GET  /api/v1/human/persistent-workspaces`
//! - `GET  /api/v1/human/persistent-workspaces/{workspace_id}/readiness`
//! - `POST /api/v1/human/persistent-workspaces/{workspace_id}/start`
//! - `POST /api/v1/human/persistent-workspaces/{workspace_id}/pause`
//! - `POST /api/v1/human/persistent-workspaces/{workspace_id}/kill`
//! - `POST /api/v1/human/persistent-workspaces/{workspace_id}/ui-ticket`
//! - `POST /api/v1/human/persistent-workspaces/{workspace_id}/sync-skills`
//!
//! Security guarantees:
//! - Tenant, principal, and capabilities come strictly from verified Rust human auth +
//!   `X-AI-Guard-Context` (never headers, query parameters, or JSON bodies).
//! - Standard users only see and act on workspaces where `owner_principal_id` matches
//!   their canonical principal. Cross-owner listing and mutation require an
//!   `Administration` context holding `ManageMemberships`. `SettleExecution`,
//!   `StopSession`, `ApproveLaunch` and other administration capabilities do not
//!   drop the owner bind. Pause and kill require `StopSession` in every mode.
//! - Re-verifies active human context (`verify_still_active`) BEFORE executing any
//!   mutating action (PNC-G4), and forwards Kill-Switch revocations directly to
//!   `KillSwitchCoordinator` so live WebSockets/SSE drop immediately.

use super::*;
use crate::aifm::{
    DataWorkspaceKillSwitchRequestV1, DataWorkspaceKillSwitchResponseV1,
    persistent_workspaces::{
        EnsurePersonalWorkspaceRequestV1, KillPersistentWorkspaceRequestV1,
        PERSISTENT_WORKSPACE_SCHEMA_V1, PersistentWorkspaceActionRequestV1,
    },
};
use uuid::Uuid;

pub(crate) const PERSISTENT_WORKSPACES_ROUTE: &str = "/human/persistent-workspaces";
pub(crate) const PERSISTENT_WORKSPACE_READINESS_ROUTE: &str =
    "/human/persistent-workspaces/{workspace_id}/readiness";
pub(crate) const PERSISTENT_WORKSPACE_START_ROUTE: &str =
    "/human/persistent-workspaces/{workspace_id}/start";
pub(crate) const PERSISTENT_WORKSPACE_PAUSE_ROUTE: &str =
    "/human/persistent-workspaces/{workspace_id}/pause";
pub(crate) const PERSISTENT_WORKSPACE_KILL_ROUTE: &str =
    "/human/persistent-workspaces/{workspace_id}/kill";
pub(crate) const PERSISTENT_WORKSPACE_UI_TICKET_ROUTE: &str =
    "/human/persistent-workspaces/{workspace_id}/ui-ticket";
pub(crate) const PERSISTENT_WORKSPACE_SYNC_SKILLS_ROUTE: &str =
    "/human/persistent-workspaces/{workspace_id}/sync-skills";
pub(crate) const DATA_WORKSPACE_KILL_SWITCH_ROUTE: &str =
    "/human/data-workspaces/{data_workspace_id}/kill-switch";

const CONTROL_BODY_MAX_BYTES: usize = 4 * 1024;
const BODY_READ_TIMEOUT: Duration = Duration::from_secs(10);

pub(in crate::api) fn is_persistent_workspace_human_template(template: &str) -> bool {
    matches!(
        template.strip_prefix(super::super::API_PREFIX),
        Some(
            PERSISTENT_WORKSPACES_ROUTE
                | PERSISTENT_WORKSPACE_READINESS_ROUTE
                | PERSISTENT_WORKSPACE_START_ROUTE
                | PERSISTENT_WORKSPACE_PAUSE_ROUTE
                | PERSISTENT_WORKSPACE_KILL_ROUTE
                | PERSISTENT_WORKSPACE_UI_TICKET_ROUTE
                | PERSISTENT_WORKSPACE_SYNC_SKILLS_ROUTE
                | DATA_WORKSPACE_KILL_SWITCH_ROUTE
        )
    )
}

pub(in crate::api) fn routes() -> Router<GatewayState> {
    Router::new()
        .route(
            PERSISTENT_WORKSPACES_ROUTE,
            get(list_workspaces)
                .post(ensure_personal_workspace)
                .layer(axum::extract::DefaultBodyLimit::max(CONTROL_BODY_MAX_BYTES)),
        )
        .route(
            PERSISTENT_WORKSPACE_READINESS_ROUTE,
            get(workspace_readiness),
        )
        .route(
            PERSISTENT_WORKSPACE_START_ROUTE,
            post(start_workspace)
                .layer(axum::extract::DefaultBodyLimit::max(CONTROL_BODY_MAX_BYTES)),
        )
        .route(
            PERSISTENT_WORKSPACE_PAUSE_ROUTE,
            post(pause_workspace)
                .layer(axum::extract::DefaultBodyLimit::max(CONTROL_BODY_MAX_BYTES)),
        )
        .route(
            PERSISTENT_WORKSPACE_KILL_ROUTE,
            post(kill_workspace)
                .layer(axum::extract::DefaultBodyLimit::max(CONTROL_BODY_MAX_BYTES)),
        )
        .route(
            PERSISTENT_WORKSPACE_UI_TICKET_ROUTE,
            post(issue_ui_ticket)
                .layer(axum::extract::DefaultBodyLimit::max(CONTROL_BODY_MAX_BYTES)),
        )
        .route(
            PERSISTENT_WORKSPACE_SYNC_SKILLS_ROUTE,
            post(sync_workspace_skills)
                .layer(axum::extract::DefaultBodyLimit::max(CONTROL_BODY_MAX_BYTES)),
        )
        .route(
            DATA_WORKSPACE_KILL_SWITCH_ROUTE,
            post(kill_data_workspace)
                .layer(axum::extract::DefaultBodyLimit::max(CONTROL_BODY_MAX_BYTES)),
        )
}

struct HumanWorkspaceCaller {
    tenant_id: String,
    principal_id: String,
    owner_display_name: Option<String>,
    is_admin: bool,
    can_stop: bool,
    can_admin_write: bool,
    can_cross_owner: bool,
}

fn owner_bind(caller: &HumanWorkspaceCaller) -> Option<String> {
    if caller.can_cross_owner {
        None
    } else {
        Some(caller.principal_id.clone())
    }
}

fn canonical_human_principal_id(principal: &PrincipalRefV1) -> ApiResult<String> {
    match principal {
        PrincipalRefV1::HumanLocal {
            installation_id,
            account_id,
        } => Ok(format!("local:{installation_id}:{account_id}")),
        PrincipalRefV1::HumanOidc { issuer, subject } => {
            let issuer_hash = hex::encode(&Sha256::digest(issuer.as_bytes())[..16]);
            let subject_hash = hex::encode(&Sha256::digest(subject.as_bytes())[..16]);
            Ok(format!("oidc:{issuer_hash}:{subject_hash}"))
        }
        PrincipalRefV1::LegacyControl { .. } | PrincipalRefV1::TrustedControl { .. } => {
            Err(failure(
                StatusCode::FORBIDDEN,
                "permission_denied",
                "Persistent workspace dashboard routes require a nominative human identity.",
                "review_permissions",
            ))
        }
    }
}

fn parse_workspace_id(raw: &str) -> ApiResult<Uuid> {
    Uuid::parse_str(raw)
        .ok()
        .filter(|id| !id.is_nil() && id.to_string() == raw)
        .ok_or_else(|| {
            failure(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "Check the persistent workspace identifier, then try again.",
                "retry",
            )
        })
}

async fn resolve_caller(
    state: &GatewayState,
    proof: &VerifiedHuman,
    headers: &HeaderMap,
    require_stop: bool,
) -> ApiResult<(Arc<RegisteredContext>, HumanWorkspaceCaller)> {
    resolve_caller_with_profile(state, proof, headers, require_stop, false).await
}

async fn resolve_caller_with_profile(
    state: &GatewayState,
    proof: &VerifiedHuman,
    headers: &HeaderMap,
    require_stop: bool,
    include_display_name: bool,
) -> ApiResult<(Arc<RegisteredContext>, HumanWorkspaceCaller)> {
    let headers_owned = headers.clone();
    let selected = headers.clone();
    let resolve = move |state: GatewayState, proof: VerifiedHuman| {
        let (context, tenant, scope) = if require_stop {
            selected_context_for_writer(&state, &proof, &headers_owned)?
        } else {
            selected_context(&state, &proof, &headers_owned)?
        };
        let principal_id = canonical_human_principal_id(scope.principal())?;
        let is_admin = scope.mode() == ContextModeV1::Administration;
        let can_stop = scope.has_capability(HumanCapabilityV1::StopSession);
        // Tenant-wide workspace control is membership administration, not
        // settlement, session stop, launch approval, or Administration mode alone.
        let can_cross_owner =
            is_admin && scope.has_capability(HumanCapabilityV1::ManageMemberships);
        let can_admin_write = is_admin
            && (scope.has_capability(HumanCapabilityV1::ManageMemberships)
                || scope.has_capability(HumanCapabilityV1::ManageGrants));
        if require_stop && !can_stop {
            return Err(failure(
                StatusCode::FORBIDDEN,
                "permission_denied",
                "This context does not hold permission to control persistent workspaces.",
                "review_permissions",
            ));
        }
        let owner_display_name = if include_display_name {
            if let Some(owned) = &state.owned_human {
                let source_idx = state
                    .tenants
                    .iter()
                    .position(|t| t.tenant_id == tenant.tenant_id);
                match (source_idx, tenant.store.sqlite().ok()) {
                    (Some(idx), Some(store)) => owned
                        .human_display_name(idx, store, &proof.credential.principal)
                        .ok()
                        .flatten(),
                    _ => None,
                }
            } else {
                tenant
                    .store
                    .sqlite()
                    .ok()
                    .and_then(|store| store.human_account(&proof.credential.principal).ok())
                    .flatten()
                    .filter(|account| account.active)
                    .map(|account| account.display_name)
            }
        } else {
            None
        };
        Ok((
            context,
            HumanWorkspaceCaller {
                tenant_id: tenant.tenant_id.clone(),
                principal_id,
                owner_display_name,
                is_admin,
                can_stop,
                can_admin_write,
                can_cross_owner,
            },
        ))
    };
    if require_stop {
        run_human_writer(state, proof, Some(&selected), resolve).await
    } else {
        run_human(state, proof, Some(&selected), resolve).await
    }
}

async fn verify_still_active(
    state: &GatewayState,
    proof: &VerifiedHuman,
    headers: &HeaderMap,
    expected: &RegisteredContext,
) -> ApiResult<()> {
    let headers_owned = headers.clone();
    let selected = headers.clone();
    let expected_id = expected.id.clone();
    let expected_ver = expected.authorization_version.clone();
    run_human_writer(state, proof, Some(&selected), move |state, proof| {
        reauthenticate_for_writer(&state, &proof)?;
        let (current, _, _) = selected_context_for_writer(&state, &proof, &headers_owned)?;
        if current.id != expected_id || current.authorization_version != expected_ver {
            return Err(context_failure("context_revoked"));
        }
        current.ensure_valid().map_err(state_failure)?;
        Ok(())
    })
    .await
}

async fn read_optional_json<T: DeserializeOwned + Default>(body: Body) -> ApiResult<T> {
    let bytes = tokio::time::timeout(
        BODY_READ_TIMEOUT,
        axum::body::to_bytes(body, CONTROL_BODY_MAX_BYTES),
    )
    .await
    .map_err(|_| {
        failure(
            StatusCode::REQUEST_TIMEOUT,
            "request_timeout",
            "Request body timed out.",
            "retry",
        )
    })?
    .map_err(|_| {
        failure(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
            "Request body exceeds maximum allowed size.",
            "retry",
        )
    })?;
    if bytes.is_empty() {
        return Ok(T::default());
    }
    let val = crate::json::decode_unique(&bytes, 16).map_err(|_| {
        failure(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "Check the request JSON payload, then try again.",
            "retry",
        )
    })?;
    serde_json::from_value(val).map_err(|_| {
        failure(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "Check the request fields, then try again.",
            "retry",
        )
    })
}

fn map_aifm_error(err: crate::aifm::AifmServiceError) -> (StatusCode, Json<Value>) {
    let status = err.status_code();
    let (code, message) = match status {
        StatusCode::NOT_FOUND => ("not_found", "Persistent workspace was not found."),
        StatusCode::FORBIDDEN => ("permission_denied", "Access to this workspace is denied."),
        StatusCode::CONFLICT => (
            "conflict",
            "This workspace cannot transition from its current state.",
        ),
        StatusCode::TOO_MANY_REQUESTS => (
            "quota_exceeded",
            "Workspace quota reached. Open or stop an existing workspace before creating a new one.",
        ),
        StatusCode::BAD_REQUEST => ("invalid_request", "Check the workspace request fields."),
        _ => (
            "service_unavailable",
            "Persistent workspace service is currently unavailable.",
        ),
    };
    failure(status, code, message, "retry")
}

#[derive(serde::Serialize)]
struct HumanPersistentWorkspaceItemV1 {
    #[serde(flatten)]
    record: crate::aifm::PersistentWorkspaceRecordV1,
    /// OPUS-033: absolute workspace UI origin (`https://w-<uuid>.<suffix>` or fixed dedicated origin).
    #[serde(skip_serializing_if = "Option::is_none")]
    ui_origin: Option<String>,
}

#[derive(serde::Serialize)]
struct HumanPersistentWorkspaceListResponseV1 {
    schema_version: String,
    items: Vec<HumanPersistentWorkspaceItemV1>,
    /// Server-authoritative authorization for `POST /persistent-workspaces/{id}/sync-skills` (AUI-3562).
    can_sync_skills: bool,
    /// Server-authoritative authorization for `POST /persistent-workspaces/{id}/start` (AUI-3563).
    can_start: bool,
}

async fn list_workspaces(
    proof: VerifiedHuman,
    State(state): State<GatewayState>,
    headers: HeaderMap,
    request_uri: axum::http::Uri,
) -> ApiResult<Json<HumanPersistentWorkspaceListResponseV1>> {
    let requested_dws = parse_optional_data_workspace_query(&request_uri)?;
    if let (Some(req_dws), Some(allowed)) = (requested_dws, proof.authorized_data_workspaces())
        && !allowed.allows_workspace_id(req_dws)
    {
        return Err(failure(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "You are not authorized to inspect persistent workspaces for this workspace.",
            "review_permissions",
        ));
    }
    let (_context, caller) = resolve_caller(&state, &proof, &headers, false).await?;
    let _ = caller.can_stop;
    let can_sync_skills = !caller.is_admin || caller.can_admin_write;
    let can_start = !caller.is_admin || caller.can_admin_write;
    let Some(service) = state.aifm.as_ref().cloned() else {
        return Ok(Json(HumanPersistentWorkspaceListResponseV1 {
            schema_version: PERSISTENT_WORKSPACE_SCHEMA_V1.to_owned(),
            items: Vec::new(),
            can_sync_skills,
            can_start,
        }));
    };
    let Some(tenant_uuid) = service.resolve_human_tenant_uuid(&caller.tenant_id) else {
        return Ok(Json(HumanPersistentWorkspaceListResponseV1 {
            schema_version: PERSISTENT_WORKSPACE_SCHEMA_V1.to_owned(),
            items: Vec::new(),
            can_sync_skills,
            can_start,
        }));
    };
    let owner_filter = owner_bind(&caller);
    let service_for_list = std::sync::Arc::clone(&service);
    let mut resp = tokio::task::spawn_blocking(move || {
        service_for_list.list_persistent_workspaces_for_human_scoped(
            tenant_uuid,
            owner_filter.as_deref(),
            requested_dws,
        )
    })
    .await
    .map_err(|_| {
        failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "service_unavailable",
            "Persistent workspace service unavailable.",
            "retry",
        )
    })?
    .map_err(map_aifm_error)?;
    if let Some(allowed) = proof.authorized_data_workspaces() {
        resp.items.retain(|item| {
            allowed.allows(item.data_workspace_id, item.data_workspace_slug.as_deref())
        });
    }
    let items = resp
        .items
        .into_iter()
        .map(|record| {
            let ui_origin = service.ui_proxy_origin_for(record.workspace_id);
            HumanPersistentWorkspaceItemV1 { record, ui_origin }
        })
        .collect();
    Ok(Json(HumanPersistentWorkspaceListResponseV1 {
        schema_version: resp.schema_version,
        items,
        can_sync_skills,
        can_start,
    }))
}

async fn ensure_personal_workspace(
    proof: VerifiedHuman,
    State(state): State<GatewayState>,
    headers: HeaderMap,
    request_uri: axum::http::Uri,
    body: Body,
) -> ApiResult<(StatusCode, Json<HumanPersistentWorkspaceItemV1>)> {
    if request_uri.query().is_some() {
        return Err(invalid_request());
    }
    let (context, caller) =
        resolve_caller_with_profile(&state, &proof, &headers, false, true).await?;
    if caller.is_admin && !caller.can_admin_write {
        return Err(failure(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Read-only administration contexts cannot provision personal workspaces.",
            "review_permissions",
        ));
    }
    let req: EnsurePersonalWorkspaceRequestV1 = read_optional_json(body).await?;
    req.validate().map_err(|_| invalid_request())?;
    let Some(service) = state.aifm.as_ref().cloned() else {
        return Err(failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "service_unavailable",
            "Persistent workspaces are not active on this gateway.",
            "none",
        ));
    };
    let Some(tenant_uuid) = service.resolve_human_tenant_uuid(&caller.tenant_id) else {
        return Err(failure(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Tenant is not bound to this persistent workspace installation.",
            "review_permissions",
        ));
    };
    // PNC-G4: verify active human context BEFORE mutating.
    verify_still_active(&state, &proof, &headers, &context).await?;
    let owner_principal_id = caller.principal_id;
    let owner_display_name = caller.owner_display_name;
    let label = req.label;
    let ks = Arc::clone(state.kill_switch());
    let allowed = proof.authorized_data_workspaces().cloned();
    let single_dws = allowed.as_ref().and_then(|a| {
        if a.allowed_ids.len() == 1 {
            let id = *a.allowed_ids.iter().next()?;
            let slug = if a.allowed_slugs.len() == 1 {
                a.allowed_slugs.iter().next().cloned()
            } else {
                None
            };
            Some((id, slug))
        } else {
            None
        }
    });
    let service_for_ensure = Arc::clone(&service);
    let (record, created) = tokio::task::spawn_blocking(move || {
        service_for_ensure.ensure_personal_persistent_workspace_for_human(
            tenant_uuid,
            &owner_principal_id,
            owner_display_name.as_deref(),
            label.as_deref(),
            &ks,
            &|id, slug| allowed.as_ref().is_none_or(|a| a.allows(id, slug)),
            single_dws,
        )
    })
    .await
    .map_err(|_| {
        failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "service_unavailable",
            "Persistent workspace service unavailable.",
            "retry",
        )
    })?
    .map_err(map_aifm_error)?;
    let ui_origin = service.ui_proxy_origin_for(record.workspace_id);
    let status = if created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((
        status,
        Json(HumanPersistentWorkspaceItemV1 { record, ui_origin }),
    ))
}

async fn workspace_readiness(
    proof: VerifiedHuman,
    State(state): State<GatewayState>,
    Path(workspace_raw): Path<String>,
    headers: HeaderMap,
    request_uri: axum::http::Uri,
) -> ApiResult<Json<crate::aifm::PersistentWorkspaceReadinessV1>> {
    if request_uri.query().is_some() {
        return Err(invalid_request());
    }
    let workspace_id = parse_workspace_id(&workspace_raw)?;
    let (_context, caller) = resolve_caller(&state, &proof, &headers, false).await?;
    let Some(service) = state.aifm.as_ref().cloned() else {
        return Err(failure(
            StatusCode::NOT_FOUND,
            "not_found",
            "Persistent workspaces are not active on this gateway.",
            "none",
        ));
    };
    let Some(tenant_uuid) = service.resolve_human_tenant_uuid(&caller.tenant_id) else {
        return Err(failure(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Tenant is not bound to this persistent workspace installation.",
            "review_permissions",
        ));
    };
    let required_owner = owner_bind(&caller);
    let ks = Arc::clone(state.kill_switch());
    let allowed = proof.authorized_data_workspaces().cloned();
    let readiness = tokio::task::spawn_blocking(move || {
        service.persistent_workspace_readiness_for_human(
            tenant_uuid,
            workspace_id,
            required_owner.as_deref(),
            &ks,
            &|id, slug| allowed.as_ref().is_none_or(|a| a.allows(id, slug)),
        )
    })
    .await
    .map_err(|_| {
        failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "service_unavailable",
            "Persistent workspace service unavailable.",
            "retry",
        )
    })?
    .map_err(map_aifm_error)?;
    Ok(Json(readiness))
}

async fn start_workspace(
    proof: VerifiedHuman,
    State(state): State<GatewayState>,
    Path(workspace_raw): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> ApiResult<Json<crate::aifm::PersistentWorkspaceRecordV1>> {
    let workspace_id = parse_workspace_id(&workspace_raw)?;
    let (context, caller) = resolve_caller(&state, &proof, &headers, false).await?;
    if caller.is_admin && !caller.can_admin_write {
        return Err(failure(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Read-only administration contexts cannot start persistent workspaces.",
            "review_permissions",
        ));
    }
    let _req: PersistentWorkspaceActionRequestV1 = read_optional_json(body).await?;
    let Some(service) = state.aifm.as_ref().cloned() else {
        return Err(failure(
            StatusCode::NOT_FOUND,
            "not_found",
            "Persistent workspaces are not active on this gateway.",
            "none",
        ));
    };
    let Some(tenant_uuid) = service.resolve_human_tenant_uuid(&caller.tenant_id) else {
        return Err(failure(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Tenant is not bound to this persistent workspace installation.",
            "review_permissions",
        ));
    };
    // PNC-G4: verify active human context BEFORE mutating.
    verify_still_active(&state, &proof, &headers, &context).await?;
    let required_owner = owner_bind(&caller);
    let actor_id = caller.principal_id;
    let ks = Arc::clone(state.kill_switch());
    let allowed = proof.authorized_data_workspaces().cloned();
    let record = tokio::task::spawn_blocking(move || {
        service.start_persistent_workspace_for_human(
            tenant_uuid,
            workspace_id,
            &actor_id,
            required_owner.as_deref(),
            &ks,
            &|id, slug| allowed.as_ref().is_none_or(|a| a.allows(id, slug)),
        )
    })
    .await
    .map_err(|_| {
        failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "service_unavailable",
            "Persistent workspace service unavailable.",
            "retry",
        )
    })?
    .map_err(map_aifm_error)?;
    Ok(Json(record))
}

async fn sync_workspace_skills(
    proof: VerifiedHuman,
    State(state): State<GatewayState>,
    Path(workspace_raw): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> ApiResult<Json<crate::aifm::PersistentWorkspaceSkillsSyncResponseV1>> {
    let workspace_id = parse_workspace_id(&workspace_raw)?;
    let (context, caller) = resolve_caller(&state, &proof, &headers, false).await?;
    if caller.is_admin && !caller.can_admin_write {
        return Err(failure(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Read-only administration contexts cannot trigger workspace skills sync.",
            "review_permissions",
        ));
    }
    let _req: PersistentWorkspaceActionRequestV1 = read_optional_json(body).await?;
    let Some(service) = state.aifm.as_ref().cloned() else {
        return Err(failure(
            StatusCode::NOT_FOUND,
            "not_found",
            "Persistent workspaces are not active on this gateway.",
            "none",
        ));
    };
    let Some(tenant_uuid) = service.resolve_human_tenant_uuid(&caller.tenant_id) else {
        return Err(failure(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Tenant is not bound to this persistent workspace installation.",
            "review_permissions",
        ));
    };
    // PNC-G4: verify active human context BEFORE mutating.
    verify_still_active(&state, &proof, &headers, &context).await?;
    let required_owner = owner_bind(&caller);
    let actor_id = caller.principal_id;
    let ks = Arc::clone(state.kill_switch());
    let allowed = proof.authorized_data_workspaces().cloned();
    let resp = tokio::task::spawn_blocking(move || {
        service.sync_persistent_workspace_skills_for_human(
            tenant_uuid,
            workspace_id,
            &actor_id,
            required_owner.as_deref(),
            &ks,
            &|id, slug| allowed.as_ref().is_none_or(|a| a.allows(id, slug)),
        )
    })
    .await
    .map_err(|_| {
        failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "service_unavailable",
            "Persistent workspace service unavailable.",
            "retry",
        )
    })?
    .map_err(map_aifm_error)?;
    Ok(Json(resp))
}

async fn pause_workspace(
    proof: VerifiedHuman,
    State(state): State<GatewayState>,
    Path(workspace_raw): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> ApiResult<Json<crate::aifm::PersistentWorkspaceRecordV1>> {
    let workspace_id = parse_workspace_id(&workspace_raw)?;
    let (context, caller) = resolve_caller(&state, &proof, &headers, true).await?;
    let req: PersistentWorkspaceActionRequestV1 = read_optional_json(body).await?;
    let Some(service) = state.aifm.as_ref().cloned() else {
        return Err(failure(
            StatusCode::NOT_FOUND,
            "not_found",
            "Persistent workspaces are not active on this gateway.",
            "none",
        ));
    };
    let Some(tenant_uuid) = service.resolve_human_tenant_uuid(&caller.tenant_id) else {
        return Err(failure(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Tenant is not bound to this persistent workspace installation.",
            "review_permissions",
        ));
    };
    // PNC-G4: verify active human context BEFORE mutating.
    verify_still_active(&state, &proof, &headers, &context).await?;
    let required_owner = owner_bind(&caller);
    let actor_id = caller.principal_id;
    let reason = req.reason.unwrap_or_else(|| "dashboard_pause".to_owned());
    let allowed = proof.authorized_data_workspaces().cloned();
    let record = tokio::task::spawn_blocking(move || {
        service.pause_persistent_workspace_for_human(
            tenant_uuid,
            workspace_id,
            &actor_id,
            required_owner.as_deref(),
            &reason,
            &|id, slug| allowed.as_ref().is_none_or(|a| a.allows(id, slug)),
        )
    })
    .await
    .map_err(|_| {
        failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "service_unavailable",
            "Persistent workspace service unavailable.",
            "retry",
        )
    })?
    .map_err(map_aifm_error)?;
    Ok(Json(record))
}

async fn kill_workspace(
    proof: VerifiedHuman,
    State(state): State<GatewayState>,
    Path(workspace_raw): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> ApiResult<Json<crate::aifm::PersistentWorkspaceDeleteResponseV1>> {
    let workspace_id = parse_workspace_id(&workspace_raw)?;
    let (context, caller) = resolve_caller(&state, &proof, &headers, true).await?;
    let req: KillPersistentWorkspaceRequestV1 = read_optional_json(body).await?;
    let Some(service) = state.aifm.as_ref().cloned() else {
        return Err(failure(
            StatusCode::NOT_FOUND,
            "not_found",
            "Persistent workspaces are not active on this gateway.",
            "none",
        ));
    };
    let Some(tenant_uuid) = service.resolve_human_tenant_uuid(&caller.tenant_id) else {
        return Err(failure(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Tenant is not bound to this persistent workspace installation.",
            "review_permissions",
        ));
    };
    // PNC-G4: verify active human context BEFORE mutating.
    verify_still_active(&state, &proof, &headers, &context).await?;
    let required_owner = owner_bind(&caller);
    let actor_id = caller.principal_id;
    let reason = req
        .reason
        .unwrap_or_else(|| "dashboard_kill_switch".to_owned());
    let ks = Arc::clone(state.kill_switch());
    let allowed = proof.authorized_data_workspaces().cloned();
    let resp = tokio::task::spawn_blocking(move || {
        service.kill_persistent_workspace_for_human(
            tenant_uuid,
            workspace_id,
            &actor_id,
            required_owner.as_deref(),
            &reason,
            req.remove_volume,
            &ks,
            &|id, slug| allowed.as_ref().is_none_or(|a| a.allows(id, slug)),
        )
    })
    .await
    .map_err(|_| {
        failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "service_unavailable",
            "Persistent workspace service unavailable.",
            "retry",
        )
    })?
    .map_err(map_aifm_error)?;
    Ok(Json(resp))
}

async fn issue_ui_ticket(
    proof: VerifiedHuman,
    State(state): State<GatewayState>,
    Path(workspace_raw): Path<String>,
    headers: HeaderMap,
) -> ApiResult<Json<crate::aifm::UiTicketResponseV1>> {
    let workspace_id = parse_workspace_id(&workspace_raw)?;
    let (context, caller) = resolve_caller(&state, &proof, &headers, false).await?;
    if caller.is_admin && !caller.can_admin_write {
        return Err(failure(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Read-only administration contexts cannot open interactive workspace sessions.",
            "review_permissions",
        ));
    }
    let Some(service) = state.aifm.as_ref().cloned() else {
        return Err(failure(
            StatusCode::NOT_FOUND,
            "not_found",
            "Persistent workspaces are not active on this gateway.",
            "none",
        ));
    };
    let Some(tenant_uuid) = service.resolve_human_tenant_uuid(&caller.tenant_id) else {
        return Err(failure(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Tenant is not bound to this persistent workspace installation.",
            "review_permissions",
        ));
    };
    verify_still_active(&state, &proof, &headers, &context).await?;
    let required_owner = owner_bind(&caller);
    let actor_id = caller.principal_id;
    let ks = Arc::clone(state.kill_switch());
    let allowed = proof.authorized_data_workspaces().cloned();
    let resp = tokio::task::spawn_blocking(move || {
        service.issue_persistent_workspace_ui_ticket_for_human(
            tenant_uuid,
            workspace_id,
            &actor_id,
            None,
            required_owner.as_deref(),
            &ks,
            &|id, slug| allowed.as_ref().is_none_or(|a| a.allows(id, slug)),
        )
    })
    .await
    .map_err(|_| {
        failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "service_unavailable",
            "Persistent workspace service unavailable.",
            "retry",
        )
    })?
    .map_err(map_aifm_error)?;
    Ok(Json(resp))
}

async fn kill_data_workspace(
    proof: VerifiedHuman,
    State(state): State<GatewayState>,
    Path(data_workspace_raw): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> ApiResult<Json<DataWorkspaceKillSwitchResponseV1>> {
    let data_workspace_id = parse_workspace_id(&data_workspace_raw)?;
    let (context, caller) = resolve_caller(&state, &proof, &headers, true).await?;
    if !caller.is_admin {
        return Err(failure(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "An Administration context with StopSession is required to trigger a workspace Kill-Switch.",
            "review_permissions",
        ));
    }
    if let Some(allowed) = proof.authorized_data_workspaces()
        && !allowed.allows_workspace_id(data_workspace_id)
    {
        return Err(failure(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "You are not authorized to trigger Kill-Switch for this workspace.",
            "review_permissions",
        ));
    }
    let req: DataWorkspaceKillSwitchRequestV1 = read_optional_json(body).await?;
    let Some(service) = state.aifm.as_ref().cloned() else {
        return Err(failure(
            StatusCode::NOT_FOUND,
            "not_found",
            "Mode 2 workspaces are not active on this gateway.",
            "none",
        ));
    };
    let Some(tenant_uuid) = service.resolve_human_tenant_uuid(&caller.tenant_id) else {
        return Err(failure(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Tenant is not bound to this workspace installation.",
            "review_permissions",
        ));
    };
    if !service.is_allowed_tenant(tenant_uuid) {
        return Err(failure(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "Tenant is not bound to this workspace installation.",
            "review_permissions",
        ));
    }
    // PNC-G4: verify active human context BEFORE mutating.
    verify_still_active(&state, &proof, &headers, &context).await?;
    let reason = req
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 256)
        .unwrap_or("dashboard_data_workspace_kill_switch")
        .to_owned();
    let revocation_id = format!("human-dws-ks-{}", Uuid::new_v4());
    let ks = Arc::clone(state.kill_switch());
    let report = service
        .kill_switch_revoke_data_workspace_for_tenant(
            tenant_uuid,
            data_workspace_id,
            &revocation_id,
            &caller.principal_id,
            &reason,
            req.remove_volumes,
            &ks,
        )
        .await
        .map_err(map_aifm_error)?;
    Ok(Json(report))
}

#[cfg(test)]
mod opus_121_owner_contract_tests {
    use super::*;

    // Shared contract vector with ovpt-aifm (`aifm_v1_common::persistent_workspaces`, OPUS-121).
    const ISS: &str = "https://sso.example.test/realms/ovpt";
    const SUB: &str = "5f2c1a8e-3b7d-4c19-9e0a-6d4b2f8c7a15";
    const OWNER: &str = "oidc:ae43034d85fec6cf9687c02932e08f41:b9f6ede26c4f17784aad08b7bde806f5";

    fn canonical(issuer: &str, subject: &str) -> String {
        let p = PrincipalRefV1::HumanOidc {
            issuer: issuer.into(),
            subject: subject.into(),
        };
        canonical_human_principal_id(&p).expect("OIDC human must map")
    }

    #[test]
    fn opus_121_oidc_owner_matches_shared_aifm_contract_vector() {
        assert_eq!(canonical(ISS, SUB), OWNER);
        assert_eq!(
            canonical(ISS, "auth0|abc"),
            "oidc:ae43034d85fec6cf9687c02932e08f41:c5d09a77163332e87cd67f4fdec08160"
        );
        // The canonical value is accepted verbatim by the Mode 2 creation endpoint.
        assert!(crate::aifm::persistent_workspaces::validate_principal_id(OWNER).is_ok());
        // Byte-exact comparison: a trailing slash on the issuer produces a distinct owner id.
        assert_ne!(canonical(&format!("{ISS}/"), SUB), OWNER);
    }
}

#[cfg(all(test, unix))]
mod m311_personal_workspace_and_bootstrap_tests {
    use super::*;
    use crate::aifm::{
        AifmAllowedImageV1, AifmClock, AifmMachineCredentialConfig, AifmMachineRole, AifmService,
        AifmServiceRuntimeOptions, PersistentWorkspaceBackend, PersistentWorkspaceBackendError,
        PersistentWorkspaceRecordV1, PersistentWorkspaceRuntimeKindV1,
    };
    use crate::build_identity::DeploymentMode;
    use crate::guard_v1::kill_switch::{KillSwitchRecord, KillSwitchScope};
    use crate::human_authority::native_fixture::NativeFixture;
    use crate::runtime::kubernetes::{
        BackendFuture, DeleteJobOutcome, JobLaunchSpec, KubernetesJobError,
        MissionResourceProfileV1, MissionRuntimeBackend, ObservedJob, ObservedJobPod,
        RuntimeClassObservation,
    };
    use axum::http::Request;
    use serde_json::json;
    use std::collections::{BTreeMap, BTreeSet};
    use std::path::Path;
    use tower::ServiceExt;

    struct FixedClock(i64);
    impl AifmClock for FixedClock {
        fn now_unix(&self) -> i64 {
            self.0
        }
    }

    struct NoopMissionBackend;
    impl MissionRuntimeBackend for NoopMissionBackend {
        fn cluster_id(&self) -> &str {
            "m311-test-cluster"
        }
        fn namespace(&self) -> &str {
            "ai-guard"
        }
        fn check_sandbox_qualified<'a>(
            &'a self,
            _: MissionResourceProfileV1,
            _: Option<&'a str>,
            _: Option<&'a str>,
        ) -> BackendFuture<'a, Option<RuntimeClassObservation>> {
            Box::pin(async { Ok(None) })
        }
        fn create_job<'a>(&'a self, _: &'a JobLaunchSpec) -> BackendFuture<'a, ObservedJob> {
            Box::pin(async { Err(KubernetesJobError::AlreadyExists) })
        }
        fn get_job<'a>(&'a self, _: &'a str) -> BackendFuture<'a, Option<ObservedJob>> {
            Box::pin(async { Ok(None) })
        }
        fn observe_job_pods<'a>(
            &'a self,
            _: &'a str,
            _: &'a str,
        ) -> BackendFuture<'a, Vec<ObservedJobPod>> {
            Box::pin(async { Ok(Vec::new()) })
        }
        fn delete_job_with_uid<'a>(
            &'a self,
            _: &'a str,
            _: &'a str,
        ) -> BackendFuture<'a, DeleteJobOutcome> {
            Box::pin(async { Ok(DeleteJobOutcome::AlreadyAbsent) })
        }
    }

    struct StubK8sWorkspaceBackend;
    impl PersistentWorkspaceBackend for StubK8sWorkspaceBackend {
        fn runtime_kind(&self) -> PersistentWorkspaceRuntimeKindV1 {
            PersistentWorkspaceRuntimeKindV1::Kubernetes
        }
        fn start_workspace(
            &self,
            _record: &PersistentWorkspaceRecordV1,
            _proxy_hmac_key: &[u8],
        ) -> Result<String, PersistentWorkspaceBackendError> {
            Ok("http://127.0.0.1:3000".to_owned())
        }
        fn pause_workspace(
            &self,
            _record: &PersistentWorkspaceRecordV1,
        ) -> Result<(), PersistentWorkspaceBackendError> {
            Ok(())
        }
        fn checkpoint_workspace(
            &self,
            _record: &PersistentWorkspaceRecordV1,
            _output_path: &Path,
        ) -> Result<(String, u64), PersistentWorkspaceBackendError> {
            Ok(("0".repeat(64), 0))
        }
        fn kill_workspace(
            &self,
            _record: &PersistentWorkspaceRecordV1,
            _remove_volume: bool,
        ) -> Result<bool, PersistentWorkspaceBackendError> {
            Ok(false)
        }
    }

    fn build_aifm_service(
        dir: &Path,
        tenant_a: Uuid,
        tenant_b: Uuid,
        attach_backend: bool,
    ) -> (Arc<AifmService>, Redactor) {
        std::fs::create_dir_all(dir).unwrap();
        let aifm_state_dir = dir.join("aifm-state");
        std::fs::create_dir_all(&aifm_state_dir).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&aifm_state_dir, std::fs::Permissions::from_mode(0o700))
                .unwrap();
        }
        let tok_path = dir.join("op.tok");
        std::fs::write(&tok_path, "op-token-for-m311-test\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tok_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        let digest = format!("sha256:{}", "a".repeat(64));
        let inst = Uuid::new_v4();
        let options = AifmServiceRuntimeOptions {
            tenant_id: tenant_a,
            installation_id: inst,
            max_active_missions: 8,
            policy_freshness_window_seconds: 3600,
            watched_policy_file: None,
            worker_service_account: "aiguard-worker".into(),
            workload_issuer: "https://issuer.test".into(),
            projected_token_audience: "ai-guard".into(),
            projected_token_expiration_seconds: 600,
            gvisor_runtime_class_name: None,
            gvisor_runtime_class_handler: None,
            worker_mtls_secret_name: Some("worker-mtls".into()),
            allowed_images: vec![AifmAllowedImageV1 {
                image_ref: format!("registry.internal/ovpt/unleash@{digest}"),
                image_digest: digest,
            }],
        };
        const M311_POLICY_JSON: &str = r#"{
  "allowed_argv": [["/usr/local/bin/unleash-worker"]],
  "denied_executables": [
    "sh","bash","curl","wget","rm","dd","mkfs","mount","umount",
    "sudo","su","docker","podman","nsenter","unshare","reboot","shutdown"
  ]
}"#;
        let initial_policy: crate::policy::Policy = serde_json::from_str(M311_POLICY_JSON).unwrap();
        let (svc, _handle, redactor) = AifmService::new_with_allowed_tenants(
            &aifm_state_dir,
            options,
            &[tenant_b],
            &[AifmMachineCredentialConfig {
                credential_id: "op-1".into(),
                principal_id: Uuid::new_v4(),
                tenant_id: tenant_a,
                installation_id: inst,
                role: AifmMachineRole::MissionOperator,
                token_file: tok_path,
                mtls_allowed_identities: Vec::new(),
            }],
            initial_policy,
            M311_POLICY_JSON.as_bytes(),
            Arc::new(NoopMissionBackend),
            Arc::new(FixedClock(1_800_000_000)),
            &Redactor::new(vec![]),
        )
        .unwrap();
        let mut aliases = BTreeMap::new();
        aliases.insert("A".to_owned(), tenant_a);
        aliases.insert("B".to_owned(), tenant_b);
        svc.attach_human_tenant_aliases(aliases).unwrap();
        svc.attach_ui_proxy_origin("https://{workspace}.ws.ai-guard.test")
            .unwrap();
        if attach_backend {
            svc.attach_persistent_workspace_backend(Arc::new(StubK8sWorkspaceBackend))
                .unwrap();
        }
        (svc, redactor)
    }

    fn owned_startup_with_redactor(
        fixture: &NativeFixture,
        extra: &Redactor,
    ) -> crate::human_authority::startup::HumanOwnedStartupBundle {
        let mut req = fixture.owned_request();
        for opts in req.sources.values_mut() {
            match opts {
                crate::human_authority::startup::HumanOwnedSourceOptions::TenantStore {
                    redactor,
                    ..
                }
                | crate::human_authority::startup::HumanOwnedSourceOptions::AuthenticationLedger {
                    redactor,
                    ..
                } => {
                    *redactor = redactor.union(extra);
                }
                #[cfg(feature = "mysql-storage")]
                crate::human_authority::startup::HumanOwnedSourceOptions::MysqlTenantStore {
                    ..
                } => {}
            }
        }
        crate::human_authority::startup::HumanOwnedStartupBundle::open_native_sqlite(req).unwrap()
    }

    async fn send_json(
        router: &Router,
        method: axum::http::Method,
        uri: &str,
        bearer: &str,
        ctx: Option<&str>,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut req = Request::builder()
            .method(method)
            .uri(uri)
            .header("authorization", format!("Bearer {bearer}"));
        if let Some(c) = ctx {
            req = req.header("x-aiguard-context", c);
        }
        let body = match body {
            Some(v) => {
                req = req.header("content-type", "application/json");
                Body::from(serde_json::to_vec(&v).unwrap())
            }
            None => Body::empty(),
        };
        let resp = router
            .clone()
            .oneshot(req.body(body).unwrap())
            .await
            .unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), 262_144)
            .await
            .unwrap();
        let json: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, json)
    }

    fn context_id(identity: &Value, mode: &str) -> String {
        identity["contexts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["mode"] == mode)
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    #[test]
    fn m311_launch_css_enforces_volt_v21_direction1_and_zero_legacy_blue() {
        let css = include_str!("../ui_proxy/launch.css");
        for required in [
            "--ovpt-bg: #F8FAFC;",
            "--ovpt-surface: #FFFFFF;",
            "--ovpt-text: #0F172A;",
            "--ovpt-volt: #E2FA66;",
            "--ovpt-volt-deep: #C5DE3B;",
            "--ovpt-accent: #0F172A;",
            "--ovpt-accent-hover: #1E293B;",
            "--ovpt-accent-fg: #FFFFFF;",
            "--ovpt-focus-ring: rgba(226, 250, 102, 0.55);",
            "--ovpt-pill-bg: #E2FA66;",
            "--ovpt-bg: #0B0F14;",
            "--ovpt-surface: #131A24;",
            "--ovpt-surface-subtle: #192231;",
            "--ovpt-border: #253244;",
            "--ovpt-text: #F8FAFC;",
            "--ovpt-accent: #E2FA66;",
            "--ovpt-accent-fg: #090D16;",
            ".launch-card::before",
            "background-color: var(--ovpt-volt);",
        ] {
            assert!(
                css.contains(required),
                "launch.css missing token {required}"
            );
        }
        let upper = css.to_ascii_uppercase();
        for forbidden in [
            "#2563EB", "#1D4ED8", "#60A5FA", "#93C5FD", "#151713", "#161714", "#1C1F19", "#272B23",
            "#E2F471", "#D6EA56", "#C8DE44", "#EFFFA1", "#171B07",
        ] {
            assert!(
                !upper.contains(forbidden),
                "launch.css must not contain forbidden hex {forbidden}"
            );
        }
    }

    #[tokio::test]
    async fn m311_ensure_personal_workspace_creates_idempotently_and_enforces_strict_schema_and_tenant_isolation()
     {
        let tmp = tempfile::tempdir().unwrap();
        let fixture = NativeFixture::new_owned_local();
        let tenant_a = Uuid::new_v4();
        let tenant_b = Uuid::new_v4();
        let (aifm, aifm_redactor) = build_aifm_service(tmp.path(), tenant_a, tenant_b, true);
        let state = GatewayState::for_owned_human_sources(
            owned_startup_with_redactor(&fixture, &aifm_redactor),
            crate::policy::Policy::default(),
            None,
            aifm_redactor.clone(),
        )
        .unwrap()
        .with_aifm(Arc::clone(&aifm), aifm_redactor)
        .unwrap();
        let router = crate::api::gateway_router(state);

        let bearer_a = NativeFixture::bearer("A");
        let bearer_b = NativeFixture::bearer("B");
        let (st, id_a) = send_json(
            &router,
            axum::http::Method::GET,
            "/api/v1/human/identity",
            &bearer_a,
            None,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{id_a}");
        let ctx_a = context_id(&id_a, "personal");

        let (st, id_b) = send_json(
            &router,
            axum::http::Method::GET,
            "/api/v1/human/identity",
            &bearer_b,
            None,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{id_b}");
        let ctx_b = context_id(&id_b, "personal");

        // 1. Rejects query parameters and any unauthorized/unknown JSON field (400 Bad Request)
        let (st, _) = send_json(
            &router,
            axum::http::Method::POST,
            "/api/v1/human/persistent-workspaces?tenant_id=B",
            &bearer_a,
            Some(&ctx_a),
            Some(json!({})),
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST);

        for forbidden_body in [
            json!({"tenant_id": tenant_b}),
            json!({"owner_principal_id": "local:other:user"}),
            json!({"role": "admin"}),
            json!({"capabilities": ["manage_memberships"]}),
            json!({"image_digest": "sha256:bad"}),
            json!({"resources": {"cpu_millicores": 16000}}),
            json!({"c14_relay_config": {"relay_url": "https://evil.test"}}),
            json!({"label": ""}),
            json!({"label": "   "}),
            json!({"label": "a".repeat(129)}),
            json!({"label": "bad\nline"}),
            json!({"label": "bad\u{202E}bidi"}),
        ] {
            let (st, body) = send_json(
                &router,
                axum::http::Method::POST,
                "/api/v1/human/persistent-workspaces",
                &bearer_a,
                Some(&ctx_a),
                Some(forbidden_body.clone()),
            )
            .await;
            assert_eq!(
                st,
                StatusCode::BAD_REQUEST,
                "must reject {forbidden_body}: got {st} {body}"
            );
        }

        // 2. First POST creates workspace (201 Created) with server-derived fields & ui_origin
        let (st, ws1) = send_json(
            &router,
            axum::http::Method::POST,
            "/api/v1/human/persistent-workspaces",
            &bearer_a,
            Some(&ctx_a),
            Some(json!({"label": "Atelier Alice"})),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{ws1}");
        let ws1_id = ws1["workspace_id"].as_str().unwrap().to_owned();
        assert_eq!(ws1["tenant_id"], tenant_a.to_string());
        assert_eq!(ws1["label"], "Atelier Alice");
        assert_eq!(ws1["runtime_kind"], "kubernetes");
        assert_eq!(ws1["resources"]["storage_mib"], 512);
        assert!(
            ws1["ui_origin"]
                .as_str()
                .is_some_and(|o| o.ends_with(".ws.ai-guard.test")),
            "expected derived ui_origin, got {ws1}"
        );

        // 3. Second POST is idempotent (200 OK, exact same workspace_id)
        let (st, ws2) = send_json(
            &router,
            axum::http::Method::POST,
            "/api/v1/human/persistent-workspaces",
            &bearer_a,
            Some(&ctx_a),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{ws2}");
        assert_eq!(ws2["workspace_id"], ws1_id);

        // 4. Cross-tenant isolation: Tenant B does not see Tenant A's workspace and creates its own on tenant_b
        let (st, list_b) = send_json(
            &router,
            axum::http::Method::GET,
            "/api/v1/human/persistent-workspaces",
            &bearer_b,
            Some(&ctx_b),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(list_b["items"].as_array().unwrap().len(), 0);

        let (st, _) = send_json(
            &router,
            axum::http::Method::GET,
            &format!("/api/v1/human/persistent-workspaces/{ws1_id}/readiness"),
            &bearer_b,
            Some(&ctx_b),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::NOT_FOUND);

        let (st, ws_b) = send_json(
            &router,
            axum::http::Method::POST,
            "/api/v1/human/persistent-workspaces",
            &bearer_b,
            Some(&ctx_b),
            Some(json!({})),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{ws_b}");
        assert_eq!(ws_b["tenant_id"], tenant_b.to_string());
        assert_ne!(ws_b["workspace_id"], ws1_id);
        assert_eq!(ws_b["label"], "Mon espace Unleash");
    }

    #[tokio::test]
    async fn m311_bootstrap_personal_context_t0_zero_admin_escalation_and_idempotence() {
        let fixture = NativeFixture::new_owned_local();
        let installation_id = fixture.source("A").installation_id;
        let fresh_account_id = Uuid::new_v4();
        let fresh_principal = PrincipalRefV1::HumanLocal {
            installation_id: installation_id.to_string(),
            account_id: fresh_account_id.to_string(),
        };
        let fresh_token = format!("aigh1_{}", "33".repeat(32));
        let fresh_digest = hex::encode(Sha256::digest(fresh_token.as_bytes()));

        let revoked_account_id = Uuid::new_v4();
        let revoked_principal = PrincipalRefV1::HumanLocal {
            installation_id: installation_id.to_string(),
            account_id: revoked_account_id.to_string(),
        };
        let revoked_token = format!("aigh1_{}", "44".repeat(32));
        let revoked_digest = hex::encode(Sha256::digest(revoked_token.as_bytes()));

        {
            let opened = fixture.open();
            // Provision fresh t=0 account + credential with ZERO memberships on Tenant A
            opened.mutate_identity(
                "A",
                IdentityChangeV1::Account {
                    expected_revision: 0,
                    account: HumanAccountV1 {
                        version: 1,
                        principal: fresh_principal.clone(),
                        display_name: "Nouvel Utilisateur".into(),
                        revision: 1,
                        active: true,
                    },
                },
            );
            opened.mutate_identity(
                "A",
                IdentityChangeV1::Credential {
                    expected_revision: 0,
                    binding: LocalCredentialV1 {
                        version: 1,
                        credential_id: Uuid::new_v4().to_string(),
                        principal: fresh_principal.clone(),
                        sha256_digest: fresh_digest,
                        revision: 1,
                        active: true,
                        expires_at: None,
                    },
                },
            );
            // Provision another account with an explicitly revoked (inactive) membership
            let revoked_mid = Uuid::new_v4().to_string();
            opened.mutate_identity(
                "A",
                IdentityChangeV1::Account {
                    expected_revision: 0,
                    account: HumanAccountV1 {
                        version: 1,
                        principal: revoked_principal.clone(),
                        display_name: "Compte Revoque".into(),
                        revision: 1,
                        active: true,
                    },
                },
            );
            opened.mutate_identity(
                "A",
                IdentityChangeV1::Credential {
                    expected_revision: 0,
                    binding: LocalCredentialV1 {
                        version: 1,
                        credential_id: Uuid::new_v4().to_string(),
                        principal: revoked_principal.clone(),
                        sha256_digest: revoked_digest,
                        revision: 1,
                        active: true,
                        expires_at: None,
                    },
                },
            );
            opened.mutate_identity(
                "A",
                IdentityChangeV1::Membership {
                    expected_revision: 0,
                    membership: MembershipV1 {
                        version: 1,
                        membership_id: revoked_mid.clone(),
                        principal: revoked_principal.clone(),
                        tenant_id: "A".into(),
                        organization_scope: "org-a".into(),
                        revision: 1,
                        active: true,
                        capabilities: BTreeSet::from([HumanCapabilityV1::ReadMetadata]),
                    },
                },
            );
            opened.mutate_identity(
                "A",
                IdentityChangeV1::Membership {
                    expected_revision: 1,
                    membership: MembershipV1 {
                        version: 1,
                        membership_id: revoked_mid,
                        principal: revoked_principal,
                        tenant_id: "A".into(),
                        organization_scope: "org-a".into(),
                        revision: 2,
                        active: false,
                        capabilities: BTreeSet::from([HumanCapabilityV1::ReadMetadata]),
                    },
                },
            );
        }

        let state = GatewayState::for_owned_human_sources(
            fixture.owned_startup(),
            crate::policy::Policy::default(),
            None,
            Redactor::new(vec![]),
        )
        .unwrap();
        let router = crate::api::gateway_router(state);

        // 1. At t=0, fresh user has 0 contexts
        let (st, id0) = send_json(
            &router,
            axum::http::Method::GET,
            "/api/v1/human/identity",
            &fresh_token,
            None,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{id0}");
        assert_eq!(id0["contexts"].as_array().unwrap().len(), 0);

        // 2. Rejects query params and any escalation/override fields (400)
        let (st, _) = send_json(
            &router,
            axum::http::Method::POST,
            "/api/v1/human/contexts/personal?tenant_id=B",
            &fresh_token,
            None,
            Some(json!({})),
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST);

        for bad_body in [
            json!({"tenant_id": "B"}),
            json!({"role": "admin"}),
            json!({"capabilities": ["manage_memberships"]}),
            json!({"organization_scope": "other"}),
            json!({"mode": "administration"}),
        ] {
            let (st, _) = send_json(
                &router,
                axum::http::Method::POST,
                "/api/v1/human/contexts/personal",
                &fresh_token,
                None,
                Some(bad_body.clone()),
            )
            .await;
            assert_eq!(st, StatusCode::BAD_REQUEST, "must reject {bad_body}");
        }

        // 3. First POST creates strictly personal context (201 Created) with ZERO admin rights
        let (st, id1) = send_json(
            &router,
            axum::http::Method::POST,
            "/api/v1/human/contexts/personal",
            &fresh_token,
            None,
            Some(json!({})),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{id1}");
        let ctxs = id1["contexts"].as_array().unwrap();
        assert_eq!(ctxs.len(), 1);
        assert_eq!(ctxs[0]["mode"], "personal");
        assert_eq!(ctxs[0]["tenant_id"], "A");
        let caps: Vec<&str> = ctxs[0]["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        for forbidden_admin_cap in [
            "read_tenant_metadata",
            "manage_memberships",
            "manage_grants",
            "read_broker_registry",
            "read_worker_registry",
            "approve_launch",
            "read_memberships",
            "read_configuration",
            "approve_egress",
            "settle_execution",
        ] {
            assert!(
                !caps.contains(&forbidden_admin_cap),
                "RBAC UX-25 violation: bootstrap granted {forbidden_admin_cap}"
            );
        }
        assert!(caps.contains(&"read_metadata"));

        // 4. Second POST is idempotent (200 OK) & subsequent GET /identity stays healthy (zero HumanDiscoveryStale)
        let (st, id2) = send_json(
            &router,
            axum::http::Method::POST,
            "/api/v1/human/contexts/personal",
            &fresh_token,
            None,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{id2}");
        assert_eq!(id2["contexts"].as_array().unwrap().len(), 1);
        assert_eq!(id2["contexts"][0]["mode"], "personal");

        let (st, id_after) = send_json(
            &router,
            axum::http::Method::GET,
            "/api/v1/human/identity",
            &fresh_token,
            None,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{id_after}");
        assert_eq!(id_after["contexts"].as_array().unwrap().len(), 1);

        // 5. Revoked membership user cannot self-reinstate (403 Forbidden)
        let (st, _) = send_json(
            &router,
            axum::http::Method::POST,
            "/api/v1/human/contexts/personal",
            &revoked_token,
            None,
            Some(json!({})),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn m311_ensure_personal_workspace_refuses_readonly_auditor_missing_backend_revoked_context_and_revoked_tenant()
     {
        let tmp = tempfile::tempdir().unwrap();
        let fixture = NativeFixture::new_owned_local();
        let installation_id = fixture.source("A").installation_id;
        let auditor_principal = PrincipalRefV1::HumanLocal {
            installation_id: installation_id.to_string(),
            account_id: Uuid::new_v4().to_string(),
        };
        let auditor_token = format!("aigh1_{}", "55".repeat(32));
        let auditor_digest = hex::encode(Sha256::digest(auditor_token.as_bytes()));
        {
            let opened = fixture.open();
            opened.mutate_identity(
                "A",
                IdentityChangeV1::Account {
                    expected_revision: 0,
                    account: HumanAccountV1 {
                        version: 1,
                        principal: auditor_principal.clone(),
                        display_name: "Auditeur Lecture".into(),
                        revision: 1,
                        active: true,
                    },
                },
            );
            opened.mutate_identity(
                "A",
                IdentityChangeV1::Credential {
                    expected_revision: 0,
                    binding: LocalCredentialV1 {
                        version: 1,
                        credential_id: Uuid::new_v4().to_string(),
                        principal: auditor_principal.clone(),
                        sha256_digest: auditor_digest,
                        revision: 1,
                        active: true,
                        expires_at: None,
                    },
                },
            );
            opened.mutate_identity(
                "A",
                IdentityChangeV1::Membership {
                    expected_revision: 0,
                    membership: MembershipV1 {
                        version: 1,
                        membership_id: Uuid::new_v4().to_string(),
                        principal: auditor_principal,
                        tenant_id: "A".into(),
                        organization_scope: "org-a".into(),
                        revision: 1,
                        active: true,
                        capabilities: BTreeSet::from([
                            HumanCapabilityV1::ReadMetadata,
                            HumanCapabilityV1::ReadTenantMetadata,
                            HumanCapabilityV1::ReadConfiguration,
                        ]),
                    },
                },
            );
        }

        // Case 1: Mode 2 backend NOT attached -> 503 ServiceUnavailable
        let tenant_a = Uuid::new_v4();
        let tenant_b = Uuid::new_v4();
        let (aifm_no_backend, redactor_nb) =
            build_aifm_service(&tmp.path().join("nb"), tenant_a, tenant_b, false);
        let state_nb = GatewayState::for_owned_human_sources(
            owned_startup_with_redactor(&fixture, &redactor_nb),
            crate::policy::Policy::default(),
            None,
            redactor_nb.clone(),
        )
        .unwrap()
        .with_aifm(aifm_no_backend, redactor_nb)
        .unwrap();
        let router_nb = crate::api::gateway_router(state_nb);
        let bearer_a = NativeFixture::bearer("A");
        let (_, id_a) = send_json(
            &router_nb,
            axum::http::Method::GET,
            "/api/v1/human/identity",
            &bearer_a,
            None,
            None,
        )
        .await;
        let ctx_a = context_id(&id_a, "personal");
        let (st, _) = send_json(
            &router_nb,
            axum::http::Method::POST,
            "/api/v1/human/persistent-workspaces",
            &bearer_a,
            Some(&ctx_a),
            Some(json!({})),
        )
        .await;
        assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
        drop(router_nb);

        // Case 2: With backend attached -> read-only auditor gets 403, revoked context gets 403, revoked tenant gets 409
        let (aifm, redactor_ok) =
            build_aifm_service(&tmp.path().join("ok"), tenant_a, tenant_b, true);
        let state = GatewayState::for_owned_human_sources(
            owned_startup_with_redactor(&fixture, &redactor_ok),
            crate::policy::Policy::default(),
            None,
            redactor_ok.clone(),
        )
        .unwrap()
        .with_aifm(Arc::clone(&aifm), redactor_ok)
        .unwrap();
        let router = crate::api::gateway_router(state.clone());

        let (_, id_aud) = send_json(
            &router,
            axum::http::Method::GET,
            "/api/v1/human/identity",
            &auditor_token,
            None,
            None,
        )
        .await;
        let aud_admin_ctx = context_id(&id_aud, "administration");
        let (st, _) = send_json(
            &router,
            axum::http::Method::POST,
            "/api/v1/human/persistent-workspaces",
            &auditor_token,
            Some(&aud_admin_ctx),
            Some(json!({})),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN);

        // Read-only auditor must ALSO be refused (403) when requesting a UI ticket on another user's workspace
        let (_, id_a_for_ticket) = send_json(
            &router,
            axum::http::Method::GET,
            "/api/v1/human/identity",
            &bearer_a,
            None,
            None,
        )
        .await;
        let alice_ctx_for_ticket = context_id(&id_a_for_ticket, "personal");
        let (st_ws, alice_ws) = send_json(
            &router,
            axum::http::Method::POST,
            "/api/v1/human/persistent-workspaces",
            &bearer_a,
            Some(&alice_ctx_for_ticket),
            Some(json!({})),
        )
        .await;
        assert_eq!(st_ws, StatusCode::CREATED, "{alice_ws}");
        let alice_ws_id = alice_ws["workspace_id"].as_str().unwrap();
        let (st_ticket, ticket_body) = send_json(
            &router,
            axum::http::Method::POST,
            &format!("/api/v1/human/persistent-workspaces/{alice_ws_id}/ui-ticket"),
            &auditor_token,
            Some(&aud_admin_ctx),
            None,
        )
        .await;
        assert_eq!(
            st_ticket,
            StatusCode::FORBIDDEN,
            "read-only auditor must never mint ui-ticket for another user's workspace: {ticket_body}"
        );

        // Revoked context (authorization_revision bumped via membership mutation) -> 403
        let (_, id_a2) = send_json(
            &router,
            axum::http::Method::GET,
            "/api/v1/human/identity",
            &bearer_a,
            None,
            None,
        )
        .await;
        let stale_ctx_a = context_id(&id_a2, "personal");
        let owned = state.owned_human.as_ref().unwrap();
        owned
            .mutate_identity_for_test(
                0,
                state.tenants[0].store.sqlite().unwrap(),
                fixture.principal(),
                |m| {
                    m.capabilities.insert(HumanCapabilityV1::StopSession);
                },
            )
            .unwrap();
        let (st, body) = send_json(
            &router,
            axum::http::Method::POST,
            "/api/v1/human/persistent-workspaces",
            &bearer_a,
            Some(&stale_ctx_a),
            Some(json!({})),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{body}");

        // Fresh context after mutation + revoked tenant -> 409 Conflict
        let (_, id_a3) = send_json(
            &router,
            axum::http::Method::GET,
            "/api/v1/human/identity",
            &bearer_a,
            None,
            None,
        )
        .await;
        let fresh_ctx_a = context_id(&id_a3, "personal");
        let _ = state.kill_switch().activate(KillSwitchRecord {
            revocation_id: "rev-test-m311".into(),
            scope: KillSwitchScope::Tenant {
                tenant_id: tenant_a.to_string(),
            },
            reason: "test revocation".into(),
            actor_id: "test-operator".into(),
            revoked_at_ms: 1_800_000_000_000,
        });
        let (st, body) = send_json(
            &router,
            axum::http::Method::POST,
            "/api/v1/human/persistent-workspaces",
            &bearer_a,
            Some(&fresh_ctx_a),
            Some(json!({})),
        )
        .await;
        assert_eq!(st, StatusCode::CONFLICT, "{body}");
    }

    #[tokio::test]
    async fn m311_dashboard_proxy_forwards_personal_context_bootstrap_and_workspace_ensure() {
        let tmp = tempfile::tempdir().unwrap();
        let fixture = NativeFixture::new_owned_local();
        let installation_id = fixture.source("A").installation_id;
        let fresh_principal = PrincipalRefV1::HumanLocal {
            installation_id: installation_id.to_string(),
            account_id: Uuid::new_v4().to_string(),
        };
        let fresh_token = format!("aigh1_{}", "66".repeat(32));
        let fresh_digest = hex::encode(Sha256::digest(fresh_token.as_bytes()));
        {
            let opened = fixture.open();
            opened.mutate_identity(
                "A",
                IdentityChangeV1::Account {
                    expected_revision: 0,
                    account: HumanAccountV1 {
                        version: 1,
                        principal: fresh_principal.clone(),
                        display_name: "Proxy Bootstrap".into(),
                        revision: 1,
                        active: true,
                    },
                },
            );
            opened.mutate_identity(
                "A",
                IdentityChangeV1::Credential {
                    expected_revision: 0,
                    binding: LocalCredentialV1 {
                        version: 1,
                        credential_id: Uuid::new_v4().to_string(),
                        principal: fresh_principal,
                        sha256_digest: fresh_digest,
                        revision: 1,
                        active: true,
                        expires_at: None,
                    },
                },
            );
        }

        let tenant_a = Uuid::new_v4();
        let tenant_b = Uuid::new_v4();
        let (aifm, aifm_redactor) = build_aifm_service(tmp.path(), tenant_a, tenant_b, true);
        let state = GatewayState::for_owned_human_sources(
            owned_startup_with_redactor(&fixture, &aifm_redactor),
            crate::policy::Policy::default(),
            None,
            aifm_redactor.clone(),
        )
        .unwrap()
        .with_aifm(aifm, aifm_redactor)
        .unwrap();
        let gw_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let gw_addr = gw_listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(async move {
            let _ = axum::serve(gw_listener, crate::api::gateway_router(state))
                .with_graceful_shutdown(async {
                    let _ = rx.await;
                })
                .await;
        });

        let front_dir = tmp.path().join("front");
        std::fs::create_dir(&front_dir).unwrap();
        std::fs::write(front_dir.join("index.html"), "<!doctype html>").unwrap();
        let dash = crate::api::dashboard_router_with_options(
            &format!("http://{gw_addr}"),
            None,
            front_dir,
            None,
            true,
            DeploymentMode::Kubernetes,
            false,
        )
        .unwrap();

        // 1. Proxy forwards POST /api/v1/human/contexts/personal WITHOUT x-aiguard-context
        let (st, id1) = send_json(
            &dash,
            axum::http::Method::POST,
            "/api/v1/human/contexts/personal",
            &fresh_token,
            None,
            Some(json!({})),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{id1}");
        let ctx_id = context_id(&id1, "personal");

        // 2. Proxy STILL rejects POST /api/v1/human/persistent-workspaces without x-aiguard-context (403 context_required)
        let (st, _) = send_json(
            &dash,
            axum::http::Method::POST,
            "/api/v1/human/persistent-workspaces",
            &fresh_token,
            None,
            Some(json!({})),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN);

        // 3. Proxy forwards POST /api/v1/human/persistent-workspaces with personal context -> 201
        let (st, ws) = send_json(
            &dash,
            axum::http::Method::POST,
            "/api/v1/human/persistent-workspaces",
            &fresh_token,
            Some(&ctx_id),
            Some(json!({})),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{ws}");
        assert_eq!(ws["tenant_id"], tenant_a.to_string());
        let _ = tx.send(());
    }

    fn provision_local_member(
        fixture: &NativeFixture,
        display_name: &str,
        token_byte: &str,
        capabilities: BTreeSet<HumanCapabilityV1>,
    ) -> String {
        let installation_id = fixture.source("A").installation_id;
        let principal = PrincipalRefV1::HumanLocal {
            installation_id: installation_id.to_string(),
            account_id: Uuid::new_v4().to_string(),
        };
        let token = format!("aigh1_{}", token_byte.repeat(32));
        let digest = hex::encode(Sha256::digest(token.as_bytes()));
        let opened = fixture.open();
        opened.mutate_identity(
            "A",
            IdentityChangeV1::Account {
                expected_revision: 0,
                account: HumanAccountV1 {
                    version: 1,
                    principal: principal.clone(),
                    display_name: display_name.into(),
                    revision: 1,
                    active: true,
                },
            },
        );
        opened.mutate_identity(
            "A",
            IdentityChangeV1::Credential {
                expected_revision: 0,
                binding: LocalCredentialV1 {
                    version: 1,
                    credential_id: Uuid::new_v4().to_string(),
                    principal: principal.clone(),
                    sha256_digest: digest,
                    revision: 1,
                    active: true,
                    expires_at: None,
                },
            },
        );
        opened.mutate_identity(
            "A",
            IdentityChangeV1::Membership {
                expected_revision: 0,
                membership: MembershipV1 {
                    version: 1,
                    membership_id: Uuid::new_v4().to_string(),
                    principal,
                    tenant_id: "A".into(),
                    organization_scope: "org-a".into(),
                    revision: 1,
                    active: true,
                    capabilities,
                },
            },
        );
        token
    }

    async fn administration_context(router: &Router, bearer: &str) -> String {
        let (st, identity) = send_json(
            router,
            axum::http::Method::GET,
            "/api/v1/human/identity",
            bearer,
            None,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{identity}");
        context_id(&identity, "administration")
    }

    fn listed_workspace_ids(list: &Value) -> Vec<String> {
        list["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["workspace_id"].as_str().unwrap().to_owned())
            .collect()
    }

    struct CrossOwnerPersonas {
        settler: String,
        settler_stop: String,
        approver: String,
        tenant_admin: String,
    }

    fn provision_cross_owner_personas(fixture: &NativeFixture) -> CrossOwnerPersonas {
        CrossOwnerPersonas {
            settler: provision_local_member(
                fixture,
                "Settle Only",
                "77",
                BTreeSet::from([
                    HumanCapabilityV1::ReadMetadata,
                    HumanCapabilityV1::SettleExecution,
                ]),
            ),
            settler_stop: provision_local_member(
                fixture,
                "Settle Stop",
                "88",
                BTreeSet::from([
                    HumanCapabilityV1::ReadMetadata,
                    HumanCapabilityV1::SettleExecution,
                    HumanCapabilityV1::StopSession,
                ]),
            ),
            approver: provision_local_member(
                fixture,
                "Approve Only",
                "99",
                BTreeSet::from([
                    HumanCapabilityV1::ReadMetadata,
                    HumanCapabilityV1::ApproveLaunch,
                ]),
            ),
            tenant_admin: provision_local_member(
                fixture,
                "Tenant Admin",
                "aa",
                BTreeSet::from([
                    HumanCapabilityV1::ReadMetadata,
                    HumanCapabilityV1::ManageMemberships,
                    HumanCapabilityV1::StopSession,
                ]),
            ),
        }
    }

    async fn start_alice_workspace(router: &Router) -> String {
        let bearer_a = NativeFixture::bearer("A");
        let (_, id_a) = send_json(
            router,
            axum::http::Method::GET,
            "/api/v1/human/identity",
            &bearer_a,
            None,
            None,
        )
        .await;
        let ctx_a = context_id(&id_a, "personal");
        let (st, alice_ws) = send_json(
            router,
            axum::http::Method::POST,
            "/api/v1/human/persistent-workspaces",
            &bearer_a,
            Some(&ctx_a),
            Some(json!({"label": "Alice atelier"})),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{alice_ws}");
        let alice_ws_id = alice_ws["workspace_id"].as_str().unwrap().to_owned();
        let (st, started) = send_json(
            router,
            axum::http::Method::POST,
            &format!("/api/v1/human/persistent-workspaces/{alice_ws_id}/start"),
            &bearer_a,
            Some(&ctx_a),
            Some(json!({})),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{started}");
        alice_ws_id
    }

    async fn assert_cross_owner_workspace_refused(
        router: &Router,
        label: &str,
        bearer: &str,
        alice_ws_id: &str,
    ) {
        let ctx = administration_context(router, bearer).await;
        let (st, list) = send_json(
            router,
            axum::http::Method::GET,
            "/api/v1/human/persistent-workspaces",
            bearer,
            Some(&ctx),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{label} list: {list}");
        assert!(
            !listed_workspace_ids(&list)
                .iter()
                .any(|id| id == alice_ws_id),
            "{label} must not list another principal's workspace: {list}"
        );
        for (method, path, body) in [
            (
                axum::http::Method::GET,
                format!("/api/v1/human/persistent-workspaces/{alice_ws_id}/readiness"),
                None,
            ),
            (
                axum::http::Method::POST,
                format!("/api/v1/human/persistent-workspaces/{alice_ws_id}/start"),
                Some(json!({})),
            ),
            (
                axum::http::Method::POST,
                format!("/api/v1/human/persistent-workspaces/{alice_ws_id}/ui-ticket"),
                None,
            ),
            (
                axum::http::Method::POST,
                format!("/api/v1/human/persistent-workspaces/{alice_ws_id}/pause"),
                Some(json!({})),
            ),
            (
                axum::http::Method::POST,
                format!("/api/v1/human/persistent-workspaces/{alice_ws_id}/kill"),
                Some(json!({})),
            ),
            (
                axum::http::Method::POST,
                format!("/api/v1/human/persistent-workspaces/{alice_ws_id}/sync-skills"),
                Some(json!({})),
            ),
        ] {
            let (st, refused) = send_json(router, method, &path, bearer, Some(&ctx), body).await;
            assert_eq!(
                st,
                StatusCode::FORBIDDEN,
                "{label} must not act on another principal's workspace via {path}: {refused}"
            );
        }
        let (st, policy) = send_json(
            router,
            axum::http::Method::GET,
            "/api/v1/human/admin/workspace-policy",
            bearer,
            Some(&ctx),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{label} policy: {policy}");
        assert_eq!(
            policy["can_sync_skills"], false,
            "{label} policy must not advertise skills sync: {policy}"
        );
    }

    async fn assert_manage_memberships_admin_can_ticket(
        router: &Router,
        tenant_admin: &str,
        alice_ws_id: &str,
    ) {
        let admin_ctx = administration_context(router, tenant_admin).await;
        let (st, admin_list) = send_json(
            router,
            axum::http::Method::GET,
            "/api/v1/human/persistent-workspaces",
            tenant_admin,
            Some(&admin_ctx),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{admin_list}");
        assert!(
            listed_workspace_ids(&admin_list)
                .iter()
                .any(|id| id == alice_ws_id),
            "ManageMemberships administration must still list tenant workspaces: {admin_list}"
        );
        let (st, ticket) = send_json(
            router,
            axum::http::Method::POST,
            &format!("/api/v1/human/persistent-workspaces/{alice_ws_id}/ui-ticket"),
            tenant_admin,
            Some(&admin_ctx),
            None,
        )
        .await;
        assert_eq!(
            st,
            StatusCode::OK,
            "ManageMemberships administration must still issue a UI ticket: {ticket}"
        );
        let (st, policy) = send_json(
            router,
            axum::http::Method::GET,
            "/api/v1/human/admin/workspace-policy",
            tenant_admin,
            Some(&admin_ctx),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{policy}");
        assert_eq!(
            policy["can_sync_skills"], true,
            "ManageMemberships administration must still advertise skills sync: {policy}"
        );
    }

    #[tokio::test]
    async fn settle_execution_and_approve_launch_cannot_cross_owner_persistent_workspaces() {
        let tmp = tempfile::tempdir().unwrap();
        let fixture = NativeFixture::new_owned_local();
        let personas = provision_cross_owner_personas(&fixture);
        let tenant_a = Uuid::new_v4();
        let tenant_b = Uuid::new_v4();
        let (aifm, aifm_redactor) = build_aifm_service(tmp.path(), tenant_a, tenant_b, true);
        let state = GatewayState::for_owned_human_sources(
            owned_startup_with_redactor(&fixture, &aifm_redactor),
            crate::policy::Policy::default(),
            None,
            aifm_redactor.clone(),
        )
        .unwrap()
        .with_aifm(Arc::clone(&aifm), aifm_redactor)
        .unwrap();
        let router = crate::api::gateway_router(state);
        let alice_ws_id = start_alice_workspace(&router).await;
        for (label, bearer) in [
            ("SettleExecution-only", personas.settler.as_str()),
            (
                "SettleExecution+StopSession",
                personas.settler_stop.as_str(),
            ),
            ("ApproveLaunch-only", personas.approver.as_str()),
        ] {
            assert_cross_owner_workspace_refused(&router, label, bearer, &alice_ws_id).await;
        }
        assert_manage_memberships_admin_can_ticket(&router, &personas.tenant_admin, &alice_ws_id)
            .await;
    }

    #[test]
    fn fb05_map_aifm_error_maps_429_quota_exceeded_explicitly() {
        let (status, Json(body)) = map_aifm_error(crate::aifm::AifmServiceError::new(
            crate::aifm::AifmErrorCodeV1::QuotaExceeded,
        ));
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(body["error"]["code"], "quota_exceeded");
        assert!(
            body["error"]["message"]
                .as_str()
                .unwrap_or("")
                .to_ascii_lowercase()
                .contains("quota"),
            "FB-05: 429 message must clearly mention workspace quota: {body}"
        );
    }
}
