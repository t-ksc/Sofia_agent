from sofia_runtime.development_planner import RepositoryDevelopmentPlanner


def test_planner_maps_repository_markers_to_stable_risk_ranked_proposals():
    inventory = {
        "root_name": "sofia",
        "findings": [
            {"kind": "TODO", "path": "src/a.py", "line": 8, "summary": "add retry"},
            {"kind": "HACK", "path": "src/b.py", "line": 12, "summary": "temporary bypass"},
        ],
        "source_files": 2,
        "test_files": 1,
        "truncated": False,
    }
    planner = RepositoryDevelopmentPlanner()
    first = planner.plan(inventory)
    second = planner.plan(inventory)

    assert first == second
    assert [item["risk"] for item in first["plans"]] == ["medium", "high"]
    assert first["plans"][0]["source"] == "repository-intelligence"
    assert first["truncated"] is False


def test_planner_adds_test_coverage_signal_as_heuristic():
    inventory = {
        "root_name": "repo",
        "findings": [],
        "source_files": 3,
        "test_files": 0,
        "truncated": False,
    }
    result = RepositoryDevelopmentPlanner().plan(inventory)

    assert len(result["plans"]) == 1
    assert result["plans"][0]["title"] == "Assess automated test coverage"
    assert "heuristic" in result["plans"][0]["description"]


def test_planner_respects_proposal_limit_and_validates_bounds():
    inventory = {
        "root_name": "repo",
        "findings": [
            {"kind": "TODO", "path": f"f{i}.py", "line": 1, "summary": ""}
            for i in range(4)
        ],
        "source_files": 4,
        "test_files": 1,
        "truncated": False,
    }
    planner = RepositoryDevelopmentPlanner()
    result = planner.plan(inventory, max_proposals=2)

    assert len(result["plans"]) == 2
    assert result["candidate_count"] == 4
    assert result["truncated"] is True
    try:
        planner.plan(inventory, max_proposals=0)
    except ValueError:
        pass
    else:
        raise AssertionError("expected ValueError")
