"""ComfyUI compute-only package entry point."""

from aiohttp import web
from comfy_api.latest import ComfyExtension
from server import PromptServer

from .batch_nodes import PJH3BatchLoadAVLatent, PJH3BatchReferenceToVideo, PJH3BatchSaveAVLatent, PJH3BatchTaskInput
from .engine import ComfyEngine
from .storage import PREFIX, WorkerStore
from .worker_routes import attach_worker_routes, endpoint, object_body
from .workflow_registry import WorkflowRegistry


WEB_DIRECTORY = "./web"


class Worker(WorkflowRegistry):
    def __init__(self, server):
        self.store = WorkerStore()
        self.engine = ComfyEngine(server)

    def view(self):
        state = self.store.state
        return {
            "hasLocalComfy": True, "role": "comfy_worker",
            "workflowSync": self.workflow_sync_state(),
            "settings": {key: state["settings"].get(key, {}) for key in ("workflowSlots", "pendingWorkflowSlots")},
            "presets": [self._public_preset(p) for p in state["presets"].values()],
            "workflows": [{k: v for k, v in w.items() if k != "graph"} for w in state["workflows"].values()],
        }


def register_worker(server):
    service = Worker(server)
    routes = server.routes
    attach_worker_routes(routes, service)

    @routes.get(PREFIX + "/state")
    @endpoint
    async def state(request):
        return web.json_response(service.view())

    @routes.get(PREFIX + "/workflows/{id}")
    @endpoint
    async def workflow(request):
        return web.json_response(service.get_workflow(request.match_info["id"]))

    @routes.post(PREFIX + "/{collection:workflows|presets}")
    @routes.put(PREFIX + "/{collection:workflows|presets}/{id}")
    @endpoint
    async def save(request):
        body = await object_body(request)
        return web.json_response(service.save_binding(request.match_info["collection"], body, request.match_info.get("id")))

    @routes.delete(PREFIX + "/presets/{id}")
    @endpoint
    async def delete(request):
        return web.json_response(service.delete_preset(request.match_info["id"]))

    return service


class PJH3WorkerExtension(ComfyExtension):
    async def get_node_list(self):
        return [PJH3BatchTaskInput, PJH3BatchReferenceToVideo, PJH3BatchSaveAVLatent, PJH3BatchLoadAVLatent]


async def comfy_entrypoint():
    register_worker(PromptServer.instance)
    return PJH3WorkerExtension()
