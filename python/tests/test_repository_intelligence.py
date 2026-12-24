from sofia_runtime.repository_intelligence import RepositoryScanner


def test_scanner_reports_markers_and_language_counts_without_executing_code(tmp_path):
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "agent.py").write_text(
        "# TODO: split planner from executor\nprint('not executed')\n", encoding="utf-8",
    )
    (tmp_path / "src" / "worker.ts").write_text(
        "// FIXME handle lease expiry\n", encoding="utf-8",
    )
    (tmp_path / ".env").write_text("TOKEN=do-not-read", encoding="utf-8")
    (tmp_path / "credentials").mkdir()
    (tmp_path / "credentials" / "config.py").write_text("# TODO private", encoding="utf-8")
    (tmp_path / "node_modules").mkdir()
    (tmp_path / "node_modules" / "vendor.py").write_text("# TODO vendor", encoding="utf-8")
    (tmp_path / "pyproject.toml").write_text("[project]\n", encoding="utf-8")
    (tmp_path / "test_agent.py").write_text("def test_agent(): pass\n", encoding="utf-8")

    result = RepositoryScanner().scan(tmp_path)

    assert result["scanned_files"] == 4
    assert result["language_counts"] == {"py": 2, "toml": 1, "ts": 1}
    assert result["source_files"] == 2
    assert result["test_files"] == 1
    assert result["test_coverage_signal"] == "tests_present"
    assert result["project_manifests"] == ["pyproject.toml"]
    assert [(item["kind"], item["path"], item["line"]) for item in result["findings"]] == [
        ("TODO", "src/agent.py", 1),
        ("FIXME", "src/worker.ts", 1),
    ]
    assert result["read_only"] is True
    assert result["executed_code"] is False


def test_scanner_is_bounded_and_does_not_follow_symlinks(tmp_path):
    (tmp_path / "a.py").write_text("# TODO first", encoding="utf-8")
    (tmp_path / "b.py").write_text("# TODO second", encoding="utf-8")
    outside = tmp_path.parent / "outside.py"
    outside.write_text("# TODO outside", encoding="utf-8")
    try:
        (tmp_path / "linked.py").symlink_to(outside)
    except OSError:
        pass

    result = RepositoryScanner(max_files=1).scan(tmp_path)

    assert result["scanned_files"] == 1
    assert result["truncated"] is True
    assert all(item["path"] != "linked.py" for item in result["findings"])


def test_scanner_rejects_non_directory_root(tmp_path):
    file_path = tmp_path / "file.txt"
    file_path.write_text("not a directory", encoding="utf-8")
    try:
        RepositoryScanner().scan(file_path)
    except ValueError as exc:
        assert "directory" in str(exc)
    else:
        raise AssertionError("expected ValueError")


def test_scanner_redacts_secret_assignments_and_reports_no_test_signal(tmp_path):
    (tmp_path / "settings.py").write_text(
        "# TODO: rotate API_KEY=super-secret-value before release\n",
        encoding="utf-8",
    )
    result = RepositoryScanner().scan(tmp_path)
    assert result["findings"][0]["summary"] == "rotate API_KEY=[REDACTED] before release"
    assert "super-secret-value" not in str(result)
    assert result["test_files"] == 0
    assert result["source_files"] == 1
    assert result["test_coverage_signal"] == "no_test_files_detected"



def test_scanner_recognizes_test_directory_conventions(tmp_path):
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "service.py").write_text("def serve(): pass\n", encoding="utf-8")
    (tmp_path / "tests").mkdir()
    (tmp_path / "tests" / "service_cases.py").write_text(
        "def verify_service(): pass\n", encoding="utf-8",
    )

    report = RepositoryScanner().scan(tmp_path)

    assert report["source_files"] == 1
    assert report["test_files"] == 1
    assert report["test_coverage_signal"] == "tests_present"
