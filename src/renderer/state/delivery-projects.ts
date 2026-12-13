import { create } from 'zustand'
import type { DeliveryProject } from '../../shared/delivery-projects'

interface DeliveryProjectsState {
  projects: DeliveryProject[]
  loading: boolean
  error: string | null
  load(): Promise<void>
  create(name: string): Promise<DeliveryProject>
  link(projectId: string, workspaceId: string): Promise<DeliveryProject>
  unlink(projectId: string, workspaceId: string): Promise<DeliveryProject>
  setRetired(projectId: string, retired: boolean): Promise<DeliveryProject>
}

export const useDeliveryProjects = create<DeliveryProjectsState>((set) => {
  let revision = 0

  function save(project: DeliveryProject): DeliveryProject {
    revision++
    set(({ projects }) => ({
      projects: projects.some(({ id }) => id === project.id)
        ? projects.map((entry) => (entry.id === project.id ? project : entry))
        : [...projects, project],
      loading: false,
      error: null
    }))
    return project
  }

  return {
    projects: [],
    loading: true,
    error: null,
    async load() {
      const requested = ++revision
      set({ loading: true })
      try {
        const projects = await window.loom.deliveryProjects.list()
        if (requested === revision) set({ projects, loading: false, error: null })
      } catch (error) {
        if (requested === revision) set({ loading: false, error: String(error) })
      }
    },
    async create(name) {
      return save(await window.loom.deliveryProjects.create(name))
    },
    async link(projectId, workspaceId) {
      return save(await window.loom.deliveryProjects.link(projectId, workspaceId))
    },
    async unlink(projectId, workspaceId) {
      return save(await window.loom.deliveryProjects.unlink(projectId, workspaceId))
    },
    async setRetired(projectId, retired) {
      return save(await window.loom.deliveryProjects.setRetired(projectId, retired))
    }
  }
})
