// Exact retained annotation source/message profile.
const annotationSchemas: Record<string, any> = {
  "message": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "id": {
        "type": "string",
        "pattern": "^[a-f0-9]{64}$"
      },
      "author": {
        "type": "string",
        "minLength": 1,
        "maxLength": 128
      },
      "at": {
        "type": "string",
        "format": "date-time"
      },
      "draft": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "source": {
            "oneOf": [
              {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                  "kind": { "const": "buffer" },
                  "documentId": { "type": "string", "pattern": "^[a-f0-9]{64}$" },
                  "version": { "type": "integer", "minimum": 1 },
                  "path": { "type": "string", "minLength": 1, "maxLength": 4096 },
                  "dirty": { "type": "boolean" }
                },
                "required": ["kind", "documentId", "version", "path", "dirty"]
              },
              {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                  "kind": { "const": "inline" }
                },
                "required": ["kind"]
              }
            ]
          },
          "sha256": {
            "type": "string",
            "pattern": "^[a-f0-9]{64}$"
          },
          "text": {
            "type": "string",
            "maxLength": 1048576
          }
        },
        "required": [
          "source",
          "sha256",
          "text"
        ]
      },
      "replyTo": {
        "type": "string",
        "pattern": "^[a-f0-9]{64}$"
      },
      "editedAt": {
        "type": "string",
        "format": "date-time"
      }
    },
    "required": [
      "id",
      "author",
      "at",
      "draft"
    ]
  },
  "thread": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "annotationId": {
        "type": "string",
        "pattern": "^[A-Za-z0-9._:@-]{1,128}$"
      },
      "version": {
        "type": "integer",
        "minimum": 1
      },
      "anchor": {
        "oneOf": [
          {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "kind": {
                "const": "document"
              },
              "documentId": {
                "type": "string",
                "minLength": 1
              },
              "version": {
                "type": "integer",
                "minimum": 1
              },
              "from": {
                "type": "integer",
                "minimum": 0
              },
              "to": {
                "type": "integer",
                "minimum": 0
              }
            },
            "required": [
              "kind",
              "documentId",
              "version",
              "from",
              "to"
            ]
          },
          {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "kind": {
                "const": "table"
              },
              "resource": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                  "id": {
                    "type": "string",
                    "minLength": 1
                  },
                  "version": {
                    "type": "string",
                    "pattern": "^[a-f0-9]{64}$"
                  }
                },
                "required": [
                  "id",
                  "version"
                ]
              },
              "entities": {
                "type": "array",
                "minItems": 1,
                "maxItems": 1024,
                "uniqueItems": true,
                "items": {
                  "type": "string",
                  "minLength": 1
                }
              }
            },
            "required": [
              "kind",
              "resource",
              "entities"
            ]
          }
        ]
      },
      "source": {
        "oneOf": [
          {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "kind": {
                "const": "table"
              },
              "resource": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                  "id": {
                    "type": "string",
                    "minLength": 1
                  },
                  "version": {
                    "type": "string",
                    "pattern": "^[a-f0-9]{64}$"
                  }
                },
                "required": [
                  "id",
                  "version"
                ]
              },
              "namespace": {
                "type": "string",
                "minLength": 1,
                "maxLength": 128
              },
              "entityKey": {
                "type": "string",
                "minLength": 1,
                "maxLength": 128
              },
              "rows": {
                "type": "array",
                "items": {
                  "type": "object",
                  "additionalProperties": {
                    "type": [
                      "string",
                      "number",
                      "boolean",
                      "null"
                    ]
                  }
                },
                "maxItems": 1024,
                "minItems": 1
              }
            },
            "required": [
              "kind",
              "resource",
              "namespace",
              "entityKey",
              "rows"
            ]
          },
          {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "kind": {
                "const": "document"
              },
              "source": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                  "kind": {
                    "const": "buffer"
                  },
                  "documentId": {
                    "type": "string",
                    "pattern": "^[a-f0-9]{64}$"
                  },
                  "version": {
                    "type": "integer",
                    "minimum": 1
                  },
                  "path": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 4096
                  },
                  "dirty": {
                    "type": "boolean"
                  }
                },
                "required": [
                  "kind",
                  "documentId",
                  "version",
                  "path",
                  "dirty"
                ]
              },
              "sha256": {
                "type": "string",
                "pattern": "^[a-f0-9]{64}$"
              },
              "from": {
                "type": "integer",
                "minimum": 0
              },
              "to": {
                "type": "integer",
                "minimum": 0
              },
              "text": {
                "type": "string",
                "maxLength": 1048576
              }
            },
            "required": [
              "kind",
              "source",
              "sha256",
              "from",
              "to",
              "text"
            ]
          }
        ]
      },
      "messages": {
        "type": "array",
        "items": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "id": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            },
            "author": {
              "type": "string",
              "minLength": 1,
              "maxLength": 128
            },
            "at": {
              "type": "string",
              "format": "date-time"
            },
            "draft": {
              "type": "object",
              "additionalProperties": false,
              "properties": {
                "source": {
                  "oneOf": [
                    {
                      "type": "object",
                      "additionalProperties": false,
                      "properties": {
                        "kind": { "const": "buffer" },
                        "documentId": { "type": "string", "pattern": "^[a-f0-9]{64}$" },
                        "version": { "type": "integer", "minimum": 1 },
                        "path": { "type": "string", "minLength": 1, "maxLength": 4096 },
                        "dirty": { "type": "boolean" }
                      },
                      "required": ["kind", "documentId", "version", "path", "dirty"]
                    },
                    {
                      "type": "object",
                      "additionalProperties": false,
                      "properties": {
                        "kind": { "const": "inline" }
                      },
                      "required": ["kind"]
                    }
                  ]
                },
                "sha256": {
                  "type": "string",
                  "pattern": "^[a-f0-9]{64}$"
                },
                "text": {
                  "type": "string",
                  "maxLength": 1048576
                }
              },
              "required": [
                "source",
                "sha256",
                "text"
              ]
            },
            "replyTo": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            },
            "editedAt": {
              "type": "string",
              "format": "date-time"
            }
          },
          "required": [
            "id",
            "author",
            "at",
            "draft"
          ]
        },
        "maxItems": 256,
        "minItems": 1
      },
      "receipts": {
        "type": "array",
        "items": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "changeId": {
              "type": "string",
              "pattern": "^[A-Za-z0-9._:@-]{1,128}$"
            },
            "requestDigest": {
              "type": "string",
              "pattern": "^[a-f0-9]{64}$"
            },
            "author": {
              "type": "string",
              "pattern": "^[A-Za-z0-9._:@-]{1,128}$"
            },
            "version": {
              "type": "integer",
              "minimum": 1
            },
            "at": {
              "type": "string",
              "format": "date-time"
            }
          },
          "required": [
            "changeId",
            "requestDigest",
            "author",
            "version",
            "at"
          ]
        },
        "maxItems": 256,
        "minItems": 1
      },
      "receipt": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "changeId": {
            "type": "string",
            "pattern": "^[A-Za-z0-9._:@-]{1,128}$"
          },
          "requestDigest": {
            "type": "string",
            "pattern": "^[a-f0-9]{64}$"
          },
          "author": {
            "type": "string",
            "pattern": "^[A-Za-z0-9._:@-]{1,128}$"
          },
          "version": {
            "type": "integer",
            "minimum": 1
          },
          "at": {
            "type": "string",
            "format": "date-time"
          }
        },
        "required": [
          "changeId",
          "requestDigest",
          "author",
          "version",
          "at"
        ]
      },
      "retainedFromVersion": {
        "type": "integer",
        "minimum": 1
      },
      "sourceStatus": {
        "oneOf": [
          {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "state": {
                "enum": [
                  "same-version",
                  "version-differs"
                ]
              },
              "currentVersion": {
                "type": "integer",
                "minimum": 1
              },
              "anchoredVersion": {
                "type": "integer",
                "minimum": 1
              }
            },
            "required": [
              "state",
              "currentVersion",
              "anchoredVersion"
            ]
          },
          {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "state": {
                "const": "same-version"
              }
            },
            "required": [
              "state"
            ]
          },
          {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "state": {
                "const": "snapshot-retained"
              }
            },
            "required": [
              "state"
            ]
          },
          {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "state": {
                "const": "source-unavailable"
              },
              "snapshot": {
                "const": "retained"
              }
            },
            "required": [
              "state",
              "snapshot"
            ]
          }
        ]
      }
    },
    "required": [
      "annotationId",
      "version",
      "anchor",
      "source",
      "messages",
      "receipts",
      "retainedFromVersion"
    ]
  }
};

import { objectSchema as obj, text, refSchema as ref } from '@rho-workspace/plugin-contracts';
const version = { type: 'integer', minimum: 1 };
const integer = { type: 'integer', minimum: 0 };
const unitCoord = { type: 'number', minimum: 0, maximum: 1 };
const changeId = { type: 'string', pattern: '^[A-Za-z0-9._:@-]{1,128}$' };
const noteText = { type: 'string', minLength: 1, maxLength: 32768 };
const replyResources = { type: 'array', maxItems: 16, uniqueItems: true, items: ref };
const scalarVal = { type: ['string', 'number', 'boolean', 'null'] };
const tableFilterSchema = obj({
  column: text,
  op: { enum: ['eq', 'neq', 'lt', 'gt', 'contains', 'isNull'] },
  value: scalarVal,
}, ['column', 'op']);
const rowSnapshotSchema = obj({
  index: integer,
  signature: { type: 'string', minLength: 1, maxLength: 4096 },
  label: { type: 'string', maxLength: 256 },
  values: { type: 'object', additionalProperties: scalarVal },
}, ['index', 'signature']);
const quoteSchema = obj({
  exact: { type: 'string', maxLength: 400 },
  prefix: { type: 'string', maxLength: 64 },
  suffix: { type: 'string', maxLength: 64 },
  sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
}, ['exact']);
const bboxSchema = obj({ x: unitCoord, y: unitCoord, width: unitCoord, height: unitCoord }, ['x', 'y', 'width', 'height']);

annotationSchemas.message.properties.resources = replyResources;
annotationSchemas.message.properties.workspaceId = changeId;
annotationSchemas.message.properties.sessionId = changeId;
annotationSchemas.thread.properties.messages.items.properties.resources = replyResources;
annotationSchemas.thread.properties.messages.items.properties.workspaceId = changeId;
annotationSchemas.thread.properties.messages.items.properties.sessionId = changeId;

export const draftSchema = obj({ documentId: text, version });

const documentAnchorSchema = obj({
  kind: { const: 'document' },
  documentId: text,
  version,
  from: integer,
  to: integer,
  path: { type: 'string', minLength: 1, maxLength: 4096 },
  lines: { type: 'array', minItems: 2, maxItems: 2, items: version },
  quote: quoteSchema,
}, ['kind', 'documentId', 'version', 'from', 'to']);

const tableAnchorSchema = obj({
  kind: { const: 'table' },
  resource: ref,
  path: { type: 'string', minLength: 1, maxLength: 4096 },
  target: { enum: ['rows', 'columns', 'cells', 'filter'] },
  entities: { type: 'array', minItems: 1, maxItems: 1024, uniqueItems: true, items: text },
  rowSnapshots: { type: 'array', minItems: 1, maxItems: 128, items: rowSnapshotSchema },
  columns: { type: 'array', minItems: 1, maxItems: 64, uniqueItems: true, items: text },
  filter: tableFilterSchema,
}, ['kind', 'resource']);

const figureAnchorSchema = obj({
  kind: { const: 'figure' },
  figure: obj({
    revision: { type: 'string', pattern: '^fr-[a-f0-9]{32}$' },
    occurrenceId: { type: 'string', pattern: '^fo-[a-f0-9]{24}$' },
    cellId: text,
    plot: version,
    page: version,
    path: { type: 'string', minLength: 1, maxLength: 4096 },
    sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
  }, []),
  layer: integer,
  marks: { type: 'array', maxItems: 5000, items: text },
  entities: obj({ keyColumn: text, values: { type: 'array', minItems: 1, maxItems: 1024, items: text } }, ['keyColumn', 'values']),
  bbox: bboxSchema,
  label: { type: 'string', maxLength: 200 },
}, ['kind', 'figure']);

const mediaAnchorSchema = obj({
  kind: { const: 'media' },
  resource: ref,
  path: { type: 'string', minLength: 1, maxLength: 4096 },
  region: bboxSchema,
  label: { type: 'string', maxLength: 200 },
}, ['kind', 'resource', 'region']);

const wholeResourceAnchor = obj({
  kind: { const: 'resource' },
  resource: ref,
  path: { type: 'string', minLength: 1, maxLength: 4096 },
}, ['kind', 'resource']);

export const anchorSchema = { oneOf: [documentAnchorSchema, tableAnchorSchema, figureAnchorSchema, mediaAnchorSchema, wholeResourceAnchor] };
annotationSchemas.thread.properties.anchor = anchorSchema;

annotationSchemas.thread.properties.source = {
  oneOf: [
    { type: 'object', properties: { kind: { const: 'table' }, resource: ref }, required: ['kind', 'resource'], additionalProperties: true },
    { type: 'object', properties: { kind: { const: 'document' }, source: { type: 'object' }, from: integer, to: integer, text: { type: 'string' }, sha256: { type: 'string' } }, required: ['kind', 'source', 'from', 'to', 'text', 'sha256'], additionalProperties: true },
    { type: 'object', properties: { kind: { const: 'resource' }, resource: ref, metadata: { type: 'object' } }, required: ['kind', 'resource', 'metadata'], additionalProperties: true },
    { type: 'object', properties: { kind: { const: 'figure' }, figure: { type: 'object' } }, required: ['kind', 'figure'], additionalProperties: true },
    { type: 'object', properties: { kind: { const: 'media' }, resource: ref, region: bboxSchema }, required: ['kind', 'resource', 'region'], additionalProperties: true },
  ],
};

const decision = obj({ id: text, author: text, at: { type: 'string' }, version, targetMessageId: text, resources: replyResources,
  status: { enum: ['accepted', 'needs-changes', 'withdrawn'] }, reason: { type: 'string' }, supersedes: text,
  draft: { type: 'object' } }, ['id', 'author', 'at', 'version', 'targetMessageId', 'resources', 'status', 'reason']);
const readReceipt = obj({
  principal: text,
  at: { type: 'string', format: 'date-time' },
  versionRead: version,
}, ['principal', 'at', 'versionRead']);
const handoffChannel = { enum: ['rho-conversation', 'new-conversation', 'external-agent', 'copy-prompt'] };
const intentText = { type: 'string', minLength: 1, maxLength: 120 };
const handoffSchema = obj({
  requestedAt: { type: 'string', format: 'date-time' },
  requestedBy: text,
  targetConversationId: { anyOf: [text, { type: 'null' }] },
  targetChannel: handoffChannel,
  targetLabel: { type: 'string', minLength: 1, maxLength: 128 },
  targetPrincipal: { type: 'string', minLength: 1, maxLength: 128 },
  epoch: version,
}, ['requestedAt', 'requestedBy']);
const claimSchema = obj({
  principal: text,
  label: { type: 'string', minLength: 1, maxLength: 128 },
  workspaceId: changeId,
  sessionId: changeId,
  claimedAt: { type: 'string', format: 'date-time' },
  expiresAt: { type: 'string', format: 'date-time' },
  ttlMs: { type: 'integer', minimum: 1000, maximum: 900000 },
}, ['principal', 'claimedAt', 'expiresAt']);

const tp = annotationSchemas.thread.properties as any;
tp.decisions = { type: 'array', maxItems: 256, items: decision };
tp.kind = { enum: ['question', 'note', 'explanation'] };
tp.stance = { enum: ['revise', 'audit', 'protect', 'compare'] };
tp.intent = intentText;
tp.status = { enum: ['open', 'resolved'] };
tp.pinned = { type: 'boolean' };
tp.handoff = { anyOf: [handoffSchema, { type: 'null' }] };
tp.lastHandoffEpoch = version;
tp.claim = { anyOf: [claimSchema, { type: 'null' }] };
tp.expiredClaim = { anyOf: [claimSchema, { type: 'null' }] };
tp.reads = { type: 'array', maxItems: 128, items: readReceipt };
tp.resolutionDeferredToReviewer = { type: 'boolean' };
tp.warnings = { type: 'array', maxItems: 16, items: { type: 'string', maxLength: 512 } };

export const inputs = {
  'annotation.create': {
    ...obj({
      annotationId: changeId,
      expectedVersion: { const: 0 },
      changeId,
      anchor: anchorSchema,
      draft: draftSchema,
      text: noteText,
      kind: { enum: ['question', 'note', 'explanation'] },
      stance: { enum: ['revise', 'audit', 'protect', 'compare'] },
      intent: intentText,
      pinned: { type: 'boolean' },
      resources: replyResources,
    }, ['annotationId', 'expectedVersion', 'changeId', 'anchor']),
    anyOf: [{ required: ['draft'] }, { required: ['text'] }],
  },
  'annotation.reply': {
    ...obj({
      annotationId: changeId,
      expectedVersion: version,
      changeId,
      replyTo: text,
      handoffEpoch: version,
      draft: draftSchema,
      text: noteText,
      intent: intentText,
      resources: replyResources,
      workspaceId: changeId,
      sessionId: changeId,
      resolve: { type: 'boolean' },
    }, ['annotationId', 'expectedVersion', 'changeId']),
    anyOf: [{ required: ['draft'] }, { required: ['text'] }],
  },
  'annotation.update': obj({
    annotationId: changeId,
    expectedVersion: version,
    changeId,
    status: { enum: ['open', 'resolved'] },
    stance: { anyOf: [{ enum: ['revise', 'audit', 'protect', 'compare'] }, { type: 'null' }] },
    intent: { anyOf: [intentText, { type: 'null' }] },
    pinned: { type: 'boolean' },
    handoff: {
      anyOf: [
        obj({
          targetConversationId: { anyOf: [text, { type: 'null' }] },
          targetChannel: handoffChannel,
          targetLabel: { type: 'string', minLength: 1, maxLength: 128 },
          targetPrincipal: { type: 'string', minLength: 1, maxLength: 128 },
        }, []),
        { type: 'null' },
      ],
    },
    claim: { anyOf: [obj({ ttlMs: { type: 'integer', minimum: 1000, maximum: 900000 }, label: { type: 'string', minLength: 1, maxLength: 128 }, workspaceId: changeId, sessionId: changeId }, []), { type: 'null' }] },
    editMessage: obj({ messageId: { type: 'string', pattern: '^[a-f0-9]{64}$' }, text: noteText }, ['messageId', 'text']),
  }, ['annotationId', 'expectedVersion', 'changeId']),
  'annotation.delete': obj({
    annotationId: changeId,
    expectedVersion: version,
    changeId,
  }, ['annotationId', 'changeId']),
  'annotation.decide': obj({ annotationId: changeId, expectedVersion: version, changeId, targetMessageId: text, resources: { ...replyResources, minItems: 1 }, status: { enum: ['accepted', 'needs-changes', 'withdrawn'] }, draft: draftSchema, supersedes: text }, ['annotationId', 'expectedVersion', 'changeId', 'targetMessageId', 'resources', 'status']),
  'annotation.read': obj({ annotationId: changeId }),
  'annotation.list': obj({}),
};
export const outputs = {
  'annotation.decide': annotationSchemas.thread,
  'annotation.create': annotationSchemas.thread,
  'annotation.reply': annotationSchemas.thread,
  'annotation.update': annotationSchemas.thread,
  'annotation.delete': obj({ annotationId: changeId, deleted: { type: 'boolean' } }, ['annotationId', 'deleted']),
  'annotation.read': annotationSchemas.thread,
  'annotation.list': { type: 'array', items: annotationSchemas.thread },
};

export const feedbackComposerPropsSchema = {
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "title": {
      "type": "string",
      "minLength": 1,
      "maxLength": 80
    },
    "taskId": {
      "type": "string",
      "pattern": "^[A-Za-z0-9._:@-]{1,128}$"
    },
    "sourceSelectionScope": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "kind": {
          "const": "shared"
        },
        "id": {
          "type": "string",
          "pattern": "^[A-Za-z0-9._:@-]{1,128}$"
        }
      },
      "required": [
        "kind",
        "id"
      ]
    }
  },
  "required": [
    "title",
    "taskId",
    "sourceSelectionScope"
  ]
};
