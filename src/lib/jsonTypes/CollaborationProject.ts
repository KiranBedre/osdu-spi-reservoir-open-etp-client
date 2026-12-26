import { v5 as uuidNameSpace } from "uuid";

import { Energistics, EtpUri } from "../client/ResqmlClient";

import { OSDUContext } from "./OsduContext";
import { getKind } from "./MilestoneKinds";

import {
  CollaborationProject,
  Data,
  LifecycleEvent
} from "./Generated/master-data/CollaborationProject.1.0.0";

/**
 * CollaborationProject - the OSDU `master-data--CollaborationProject` record
 * RDDMS proposes to the Project-and-Workflow service (PWS) for an ETP
 * dataspace (`POST /dataspaces/{id}/collaboration`).
 *
 * PWS owns the record once created. Its `Namespace` is the collaboration
 * uuid Storage expects in `x-collaboration: id=<Namespace>,application=…`;
 * WIP records written with that header live in the project namespace until
 * published, trusted records are assigned to the project by id.
 */

export const RDDMS_COLLABORATION_NAMESPACE =
  "6ba7b810-9dad-11d1-80b4-00c04fd430c8";

class CollaborationProjectOSDU implements CollaborationProject {
  public acl = { owners: [] as string[], viewers: [] as string[] };
  public kind: string;
  public legal = {
    legaltags: [] as string[],
    otherRelevantDataCountries: [] as string[]
  };
  public ancestry?: undefined;
  public createTime: string;
  public modifyTime: string;
  public id: string;
  public version = 1;
  public tags?: { [key: string]: string };
  public data: Data;

  constructor(
    dataspace: Energistics.Etp.v12.Datatypes.Object.Dataspace,
    context: OSDUContext,
    collaborationId: string,
    isLocked?: boolean
  ) {
    this.kind =
      getKind("CollaborationProject") ??
      "osdu:wks:master-data--CollaborationProject:1.0.0";

    this.createTime = new Date(
      Number(dataspace.storeCreated / BigInt(1000))
    ).toISOString();
    this.modifyTime = dataspace.storeLastWrite
      ? new Date(Number(dataspace.storeLastWrite / BigInt(1000))).toISOString()
      : this.createTime;

    this.id = `${context.partition}:master-data--CollaborationProject:${collaborationId}`;

    const etpUri = new EtpUri(dataspace.uri);
    const lifecycleStatus = isLocked ? "Closed" : "Open";

    // Build lifecycle events from dataspace timestamps
    const lifecycleEvents: LifecycleEvent[] = [
      {
        EventType: "Created",
        EventDateTime: this.createTime,
        EventDescription: `Dataspace '${etpUri.dataSpace}' created`
      }
    ];
    if (
      dataspace.storeLastWrite &&
      dataspace.storeLastWrite !== dataspace.storeCreated
    ) {
      lifecycleEvents.push({
        EventType: "LastModified",
        EventDateTime: this.modifyTime,
        EventDescription: `Dataspace '${etpUri.dataSpace}' last modified`
      });
    }
    if (isLocked) {
      lifecycleEvents.push({
        EventType: "Locked",
        EventDateTime: this.modifyTime,
        EventDescription: `Dataspace '${etpUri.dataSpace}' locked (read-only)`
      });
    }

    this.data = {
      ExistenceKind: context.addReferenceData("ExistenceKind", "Actual"),
      Name: dataspace.path ?? etpUri.dataSpace,
      ProjectName: dataspace.path ?? etpUri.dataSpace,
      Description: `Collaboration project for ETP dataspace '${etpUri.dataSpace}'`,
      // PWS/Storage collaboration id (must be a uuid, unique per project).
      Namespace: collaborationId,
      LifecycleStatusID: `${context.partition}:reference-data--CollaborationProjectLifecycleStatus:${lifecycleStatus}:`,
      CreationDateTime: this.createTime,
      LifecycleEvents: lifecycleEvents,
      DefaultWIPACL: undefined,
      ProjectContributorACL: undefined,
      ExtensionProperties: {
        DataspaceURI: dataspace.uri
      }
    };

    // Apply dataspace ACL
    const aclLegal = context.dataspaceACLs.get(dataspace.uri);
    if (aclLegal) {
      this.acl = aclLegal.acl;
      this.legal = aclLegal.legal;
      // WIP resources inherit the dataspace ACL by default
      this.data.DefaultWIPACL = aclLegal.acl;
      this.data.ProjectContributorACL = aclLegal.acl;
    }

    this.tags = context.tags;
  }
}

/**
 * Create a CollaborationProject manifest record from an ETP dataspace.
 *
 * @param dataspace - The ETP dataspace object
 * @param context - OSDU context (partition, ACLs, etc.)
 * @param collaborationId - The deterministic UUID for this collaboration
 * @param isLocked - Whether the dataspace is currently locked
 */
export const CollaborationProjectManifest = (
  dataspace: Energistics.Etp.v12.Datatypes.Object.Dataspace,
  context: OSDUContext,
  collaborationId: string,
  isLocked?: boolean
): CollaborationProject =>
  new CollaborationProjectOSDU(dataspace, context, collaborationId, isLocked);

/**
 * Derive a deterministic collaboration UUID from a dataspace name, used when
 * a collaboration is bound to a dataspace without naming an existing project.
 */
export const deriveCollaborationId = (dataspaceName: string): string =>
  uuidNameSpace(dataspaceName, RDDMS_COLLABORATION_NAMESPACE);
