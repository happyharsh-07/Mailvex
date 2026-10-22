export function mergeTraits(existingJson, incoming) {
  let merged = {};
  if (existingJson) {
    if (typeof existingJson === 'string' || Buffer.isBuffer(existingJson)) {
      const str = existingJson.toString('utf8').trim();
      if (str) {
        try {
          const parsed = JSON.parse(str);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            merged = { ...parsed };
          }
        } catch {
          // ignore malformed existing traits
        }
      }
    } else if (typeof existingJson === 'object' && !Array.isArray(existingJson)) {
      merged = { ...existingJson };
    }
  }

  if (incoming && typeof incoming === 'object') {
    for (const [k, v] of Object.entries(incoming)) {
      if (v !== null && v !== undefined) {
        merged[k] = v;
      }
    }
  }
  return merged;
}

export class Enricher {
  /**
   * @param {{
   *   findContactByUserId: (workspaceId: string, userId: string) => Promise<any>,
   *   findContactByAnonymousId: (workspaceId: string, anonymousId: string) => Promise<any>,
   *   upsertContact: (workspaceId: string, userId: string, anonymousId: string, traits: any) => Promise<string>,
   *   upsertAnonymousContact: (workspaceId: string, anonymousId: string, traits: any) => Promise<string>,
   *   mergeAnonymousIntoContact: (workspaceId: string, contactId: string, anonymousId: string) => Promise<void>,
   * }} db
   * @param {ReturnType<import('../../observability/logger.js').createLogger>} logger
   */
  constructor(db, logger) {
    this.db = db;
    this.logger = logger;
  }

  async enrich(ev) {
    const res = {
      contactId: '',
      mergedTraits: undefined,
      enrichedData: {
        eventType: ev.eventType,
      },
    };

    if (ev.eventType === 'identify') {
      return this.handleIdentify(ev, res);
    }
    if (ev.eventType === 'alias') {
      return this.handleAlias(ev, res);
    }
    return this.handleTrack(ev, res);
  }

  async handleTrack(ev, res) {
    if (ev.userId) {
      let contact;
      try {
        contact = await this.db.findContactByUserId(ev.workspaceId, ev.userId);
      } catch (err) {
        throw new Error(`find contact by userId: ${err.message}`, { cause: err });
      }
      if (contact) {
        res.contactId = contact.id;
        res.mergedTraits = mergeTraits(contact.traits, ev.traits);
        return res;
      }

      try {
        const id = await this.db.upsertContact(
          ev.workspaceId,
          ev.userId,
          ev.anonymousId ?? '',
          ev.traits ?? {},
        );
        res.contactId = id;
        res.mergedTraits = ev.traits ?? {};
        return res;
      } catch (err) {
        throw new Error(`upsert contact: ${err.message}`, { cause: err });
      }
    }

    if (ev.anonymousId) {
      let contact;
      try {
        contact = await this.db.findContactByAnonymousId(ev.workspaceId, ev.anonymousId);
      } catch (err) {
        throw new Error(`find contact by anonymousId: ${err.message}`, { cause: err });
      }
      if (contact) {
        res.contactId = contact.id;
        res.mergedTraits = mergeTraits(contact.traits, ev.traits);
        return res;
      }

      try {
        const id = await this.db.upsertAnonymousContact(
          ev.workspaceId,
          ev.anonymousId,
          ev.traits ?? {},
        );
        res.contactId = id;
        res.mergedTraits = ev.traits ?? {};
        return res;
      } catch (err) {
        throw new Error(`upsert anonymous contact: ${err.message}`, { cause: err });
      }
    }

    this.logger.warn('event has no userId or anonymousId', {
      event_id: ev.eventId,
      workspace_id: ev.workspaceId,
    });
    return res;
  }

  async handleIdentify(ev, res) {
    if (!ev.userId) {
      return this.handleTrack(ev, res);
    }

    let id;
    try {
      id = await this.db.upsertContact(
        ev.workspaceId,
        ev.userId,
        ev.anonymousId ?? '',
        ev.traits ?? {},
      );
    } catch (err) {
      throw new Error(`upsert contact (identify): ${err.message}`, { cause: err });
    }
    res.contactId = id;
    res.mergedTraits = ev.traits ?? {};

    if (ev.anonymousId) {
      try {
        const anonContact = await this.db.findContactByAnonymousId(ev.workspaceId, ev.anonymousId);
        if (anonContact && anonContact.id !== id) {
          try {
            await this.db.mergeAnonymousIntoContact(ev.workspaceId, id, ev.anonymousId);
          } catch (mergeErr) {
            this.logger.warn('merge anonymous into contact failed', {
              error: mergeErr,
              contact_id: id,
            });
          }
        }
      } catch (err) {
        this.logger.warn('find anonymous contact failed during identify', {
          error: err,
          anonymous_id: ev.anonymousId,
        });
      }
    }

    res.enrichedData.identified = true;
    return res;
  }

  async handleAlias(ev, res) {
    if (!ev.userId || !ev.anonymousId) {
      this.logger.warn('alias event missing userId or anonymousId', {
        event_id: ev.eventId,
      });
      return res;
    }

    let id;
    try {
      id = await this.db.upsertContact(
        ev.workspaceId,
        ev.userId,
        ev.anonymousId,
        ev.traits ?? {},
      );
    } catch (err) {
      throw new Error(`upsert contact (alias): ${err.message}`, { cause: err });
    }
    res.contactId = id;

    try {
      await this.db.mergeAnonymousIntoContact(ev.workspaceId, id, ev.anonymousId);
    } catch (err) {
      throw new Error(`merge alias: ${err.message}`, { cause: err });
    }

    res.enrichedData.aliased = true;
    res.mergedTraits = ev.traits ?? {};
    return res;
  }
}
