import type { EnvironmentProject } from "@specweave-studio/client-runtime/state/shell";
import {
  logicalProjectTitle,
  type EnvironmentId,
  type ProjectId,
} from "@specweave-studio/contracts";

import { useTx } from "../../i18n";
import { derivePhysicalProjectKeyFromPath } from "../../logicalProject";
import {
  cachedCopyFoundLabelKey,
  invalidateProjectCopyCaches,
  projectCopiesDiscoveryKey,
  useProjectCopiesDiscoveries,
} from "../../studio/projectCopiesState";
import { projectWorkspaceSearch } from "../../studio/projectPaneThreads";
import { AddToMachineDialog } from "../chat/AddToMachineDialog";
import { AddMachinePickerDialog } from "../chat/ExistingProjectCopy";

/**
 * Coordinates the 1543 Add-to-machine picker and AddToMachineDialog launched from
 * `ProjectMachineHandoff` (machine menu / Add to another machine), including the
 * fallback back into whole-folder copy and post-add navigation.
 */
export function ProjectAddMachineOverlay(props: {
  readonly project: EnvironmentProject;
  readonly folderProjects: ReadonlyArray<EnvironmentProject>;
  readonly addable: ReadonlyArray<{
    readonly id: EnvironmentId;
    readonly label: string;
    readonly unavailable: string | null;
  }>;
  readonly pickerOpen: boolean;
  readonly dialogMachine: EnvironmentId | null;
  readonly onPickerOpenChange: (open: boolean) => void;
  readonly onDialogMachineChange: (machine: EnvironmentId | null) => void;
  readonly onCopyWholeFolder: (machine?: EnvironmentId) => void;
  readonly onCompareFiles: (copy: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }) => void;
  readonly onRememberMachine: (environmentId: EnvironmentId) => void;
  readonly onNavigate: (input: {
    readonly projectKey: string;
    readonly search: ReturnType<typeof projectWorkspaceSearch>;
  }) => void;
}) {
  const tx = useTx();
  const discoveryOf = useProjectCopiesDiscoveries();
  const { project } = props;

  const translateUnavailable = (reason: string | null): string | null => {
    if (reason === "Connect first") return tx("Connect first");
    if (reason === "Permission required") return tx("Permission required");
    if (reason === "Connecting…") return tx("Connecting…");
    return reason;
  };

  return (
    <>
      <AddMachinePickerDialog
        open={props.pickerOpen}
        title={logicalProjectTitle(project)}
        machines={props.addable.map((item) => {
          const foundKey = cachedCopyFoundLabelKey(
            discoveryOf(projectCopiesDiscoveryKey(project.environmentId, project.id, item.id)),
          );
          return {
            id: item.id,
            label: item.label,
            unavailableReason: translateUnavailable(item.unavailable),
            foundLabel: foundKey ? tx(foundKey) : null,
          };
        })}
        onSelect={(environmentId) => {
          props.onPickerOpenChange(false);
          props.onDialogMachineChange(environmentId);
        }}
        onClose={() => props.onPickerOpenChange(false)}
      />
      {props.dialogMachine ? (
        <AddToMachineDialog
          open
          source={project}
          destinationEnvironmentId={props.dialogMachine}
          onCopyWholeFolder={(environmentId) => {
            props.onDialogMachineChange(null);
            props.onCopyWholeFolder(environmentId);
          }}
          onCompareFiles={({ environmentId, projectId }) => {
            props.onDialogMachineChange(null);
            props.onCompareFiles({ environmentId, projectId });
          }}
          onOpenChange={(next) => {
            if (!next) props.onDialogMachineChange(null);
          }}
          onAdded={({ environmentId, projectId }) => {
            props.onRememberMachine(environmentId);
            invalidateProjectCopyCaches({
              sourceEnvironmentId: project.environmentId,
              sourceProjectId: project.id,
              destinationEnvironmentId: environmentId,
            });
            props.onDialogMachineChange(null);
            const added = props.folderProjects.find(
              (item) => item.environmentId === environmentId && item.id === projectId,
            );
            const logicalId =
              added?.workspaceSettings?.logicalProject?.id ??
              project.workspaceSettings?.logicalProject?.id ??
              null;
            const projectKey = logicalId
              ? `logical-project:${logicalId}`
              : added?.workspaceRoot
                ? derivePhysicalProjectKeyFromPath(environmentId, added.workspaceRoot)
                : null;
            if (projectKey) {
              props.onNavigate({
                projectKey,
                search: projectWorkspaceSearch(null, `${environmentId}:${projectId}`),
              });
            }
          }}
        />
      ) : null}
    </>
  );
}
