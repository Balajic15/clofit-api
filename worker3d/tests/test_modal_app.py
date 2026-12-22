import pytest

modal = pytest.importorskip("modal")


def test_modal_wraps_the_same_app_and_runs_jobs_on_the_gpu_function():
    import app as worker_app
    import modal_app

    assert modal_app.app.name == "clofit-worker3d"
    # On Modal, /run hands the job to the GPU function instead of a thread in the web container.
    assert worker_app._runner is modal_app.spawn_job
