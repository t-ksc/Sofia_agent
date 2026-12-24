//! Deterministic domain primitives for Sofia's Universal Agent Army.
//!
//! This crate validates army definitions. It deliberately does not execute tools,
//! schedule production jobs, or replace Sofia's central authorization gateway.

use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentSpec {
    pub id: String,
    pub tenant_id: String,
    pub army_id: String,
    pub name: String,
    /// User-defined role; deliberately not an enum.
    pub role: String,
    pub objective: String,
    /// User-defined capability labels. Actual grants are resolved by policy at runtime.
    pub capabilities: Vec<String>,
    pub model_profile: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArmySpec {
    pub id: String,
    pub tenant_id: String,
    pub owner_id: String,
    pub name: String,
    pub commander_id: String,
    pub agent_ids: Vec<String>,
    pub child_army_ids: Vec<String>,
    pub max_concurrency: u32,
    pub budget_units: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ValidationError {
    EmptyField(&'static str),
    DuplicateAgentId(String),
    DuplicateArmyId(String),
    DuplicateMember(String),
    CommanderNotMember { army_id: String, commander_id: String },
    AgentArmyMismatch { agent_id: String, army_id: String },
    AgentTenantMismatch { agent_id: String, army_id: String },
    MissingChildArmy { parent_id: String, child_id: String },
    CrossTenantChild { parent_id: String, child_id: String },
    SelfNesting(String),
    HierarchyCycle(String),
    ZeroConcurrency(String),
    ZeroBudget(String),
}

fn non_empty(value: &str, field: &'static str) -> Result<(), ValidationError> {
    if value.trim().is_empty() {
        Err(ValidationError::EmptyField(field))
    } else {
        Ok(())
    }
}

pub fn validate_agent(agent: &AgentSpec) -> Result<(), ValidationError> {
    non_empty(&agent.id, "agent.id")?;
    non_empty(&agent.tenant_id, "agent.tenant_id")?;
    non_empty(&agent.army_id, "agent.army_id")?;
    non_empty(&agent.name, "agent.name")?;
    non_empty(&agent.role, "agent.role")?;
    non_empty(&agent.objective, "agent.objective")?;
    non_empty(&agent.model_profile, "agent.model_profile")?;
    for capability in &agent.capabilities {
        non_empty(capability, "agent.capabilities[]")?;
    }
    Ok(())
}

pub fn validate_army(army: &ArmySpec) -> Result<(), ValidationError> {
    non_empty(&army.id, "army.id")?;
    non_empty(&army.tenant_id, "army.tenant_id")?;
    non_empty(&army.owner_id, "army.owner_id")?;
    non_empty(&army.name, "army.name")?;
    non_empty(&army.commander_id, "army.commander_id")?;

    if army.max_concurrency == 0 {
        return Err(ValidationError::ZeroConcurrency(army.id.clone()));
    }
    if army.budget_units == 0 {
        return Err(ValidationError::ZeroBudget(army.id.clone()));
    }

    let mut members = HashSet::new();
    for id in &army.agent_ids {
        non_empty(id, "army.agent_ids[]")?;
        if !members.insert(id) {
            return Err(ValidationError::DuplicateMember(id.clone()));
        }
    }
    if !members.contains(&army.commander_id) {
        return Err(ValidationError::CommanderNotMember {
            army_id: army.id.clone(),
            commander_id: army.commander_id.clone(),
        });
    }

    let mut children = HashSet::new();
    for id in &army.child_army_ids {
        non_empty(id, "army.child_army_ids[]")?;
        if id == &army.id {
            return Err(ValidationError::SelfNesting(army.id.clone()));
        }
        if !children.insert(id) {
            return Err(ValidationError::DuplicateMember(id.clone()));
        }
    }
    Ok(())
}

pub fn validate_army_agents(
    army: &ArmySpec,
    agents: &[AgentSpec],
) -> Result<(), ValidationError> {
    validate_army(army)?;
    let mut by_id: HashMap<&str, &AgentSpec> = HashMap::new();
    for agent in agents {
        validate_agent(agent)?;
        if by_id.insert(agent.id.as_str(), agent).is_some() {
            return Err(ValidationError::DuplicateAgentId(agent.id.clone()));
        }
    }

    for id in &army.agent_ids {
        let agent = by_id.get(id.as_str()).ok_or_else(|| {
            ValidationError::EmptyField("army references an unknown agent")
        })?;
        validate_agent(agent)?;
        if agent.army_id != army.id {
            return Err(ValidationError::AgentArmyMismatch {
                agent_id: agent.id.clone(),
                army_id: army.id.clone(),
            });
        }
        if agent.tenant_id != army.tenant_id {
            return Err(ValidationError::AgentTenantMismatch {
                agent_id: agent.id.clone(),
                army_id: army.id.clone(),
            });
        }
    }
    Ok(())
}

/// Validate all army IDs, child references, tenant boundaries, and acyclicity.
pub fn validate_hierarchy(armies: &[ArmySpec]) -> Result<(), ValidationError> {
    let mut by_id = HashMap::new();
    for army in armies {
        validate_army(army)?;
        if by_id.insert(army.id.as_str(), army).is_some() {
            return Err(ValidationError::DuplicateArmyId(army.id.clone()));
        }
    }

    for army in armies {
        for child_id in &army.child_army_ids {
            let child = by_id.get(child_id.as_str()).ok_or_else(|| {
                ValidationError::MissingChildArmy {
                    parent_id: army.id.clone(),
                    child_id: child_id.clone(),
                }
            })?;
            if child.tenant_id != army.tenant_id {
                return Err(ValidationError::CrossTenantChild {
                    parent_id: army.id.clone(),
                    child_id: child_id.clone(),
                });
            }
        }
    }

    // Iterative three-colour DFS avoids call-stack exhaustion on deeply nested
    // user-created hierarchies. 0 = unseen, 1 = visiting, 2 = complete.
    let mut marks: HashMap<&str, u8> = HashMap::new();
    for army in armies {
        if marks.get(army.id.as_str()).copied().unwrap_or(0) == 2 {
            continue;
        }
        let mut stack: Vec<(&str, bool)> = vec![(army.id.as_str(), false)];
        while let Some((id, exiting)) = stack.pop() {
            if exiting {
                marks.insert(id, 2);
                continue;
            }
            match marks.get(id).copied().unwrap_or(0) {
                1 => return Err(ValidationError::HierarchyCycle(id.to_owned())),
                2 => continue,
                _ => {}
            }
            marks.insert(id, 1);
            stack.push((id, true));
            if let Some(current) = by_id.get(id) {
                for child_id in current.child_army_ids.iter().rev() {
                    match marks.get(child_id.as_str()).copied().unwrap_or(0) {
                        1 => return Err(ValidationError::HierarchyCycle(child_id.clone())),
                        2 => {}
                        _ => stack.push((child_id.as_str(), false)),
                    }
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn army(id: &str, children: Vec<&str>) -> ArmySpec {
        ArmySpec {
            id: id.into(),
            tenant_id: "tenant-a".into(),
            owner_id: "owner-a".into(),
            name: format!("Army {id}"),
            commander_id: "agent-1".into(),
            agent_ids: vec!["agent-1".into()],
            child_army_ids: children.into_iter().map(str::to_owned).collect(),
            max_concurrency: 4,
            budget_units: 100,
        }
    }

    fn agent(army_id: &str) -> AgentSpec {
        AgentSpec {
            id: "agent-1".into(),
            tenant_id: "tenant-a".into(),
            army_id: army_id.into(),
            name: "Custom specialist".into(),
            role: "any-user-defined-role".into(),
            objective: "Complete assigned work".into(),
            capabilities: vec!["custom.capability".into()],
            model_profile: "default".into(),
        }
    }

    #[test]
    fn accepts_user_defined_roles_and_capabilities() {
        assert!(validate_agent(&agent("army-a")).is_ok());
    }

    #[test]
    fn requires_commander_to_be_a_member() {
        let mut value = army("army-a", vec![]);
        value.agent_ids.clear();
        assert!(matches!(
            validate_army(&value),
            Err(ValidationError::CommanderNotMember { .. })
        ));
    }

    #[test]
    fn rejects_cross_tenant_agent_membership() {
        let mut value = agent("army-a");
        value.tenant_id = "tenant-b".into();
        assert!(matches!(
            validate_army_agents(&army("army-a", vec![]), &[value]),
            Err(ValidationError::AgentTenantMismatch { .. })
        ));
    }

    #[test]
    fn rejects_duplicate_agent_definitions() {
        let value = army("army-a", vec![]);
        let duplicate = agent("army-a");
        assert!(matches!(
            validate_army_agents(&value, &[duplicate.clone(), duplicate]),
            Err(ValidationError::DuplicateAgentId(_))
        ));
    }

    #[test]
    fn rejects_dangling_child_armies() {
        assert!(matches!(
            validate_hierarchy(&[army("army-a", vec!["missing"])]),
            Err(ValidationError::MissingChildArmy { .. })
        ));
    }

    #[test]
    fn rejects_cross_tenant_child_armies() {
        let parent = army("army-a", vec!["army-b"]);
        let mut child = army("army-b", vec![]);
        child.tenant_id = "tenant-b".into();
        assert!(matches!(
            validate_hierarchy(&[parent, child]),
            Err(ValidationError::CrossTenantChild { .. })
        ));
    }

    #[test]
    fn rejects_hierarchy_cycles() {
        assert!(matches!(
            validate_hierarchy(&[
                army("army-a", vec!["army-b"]),
                army("army-b", vec!["army-a"])
            ]),
            Err(ValidationError::HierarchyCycle(_))
        ));
    }

    #[test]
    fn rejects_unbounded_runtime_settings() {
        let mut value = army("army-a", vec![]);
        value.max_concurrency = 0;
        assert!(matches!(
            validate_army(&value),
            Err(ValidationError::ZeroConcurrency(_))
        ));
    }
}
