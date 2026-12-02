#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { google } from 'googleapis';
import { z } from 'zod';
import { loadAuthClient } from './auth.js';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
const __filename = fileURLToPath(import.meta.url);
const SERVER_INSTRUCTIONS = [
    'Google Classroom tools for teachers. Course content is real; prefer reads before writes.',
    'Pagination: every list and search tool returns one page as {items, nextPageToken}. Repeat the call with pageToken set to nextPageToken until nextPageToken is null before concluding that something does not exist.',
    'Drafts: new posts are created as DRAFT. Set state to PUBLISHED only when the user explicitly asks for immediate publication. A scheduledTime always creates a DRAFT that Classroom publishes later; pass null to a patch tool to cancel a schedule. List tools include drafts by default.',
    'Write tools are not retried automatically. After a failed write, read the target back before trying again.',
    'Student submissions: classroom_list_submissions returns userId values. Set includeStudents to true, or call classroom_list_students, to map them to names.',
].join('\n');
const text = (min = 1) => z.string().min(min);
const attachment = z.strictObject({
    type: z.enum(['driveFile', 'link', 'youtubeVideo', 'form']),
    idOrUrl: text(),
});
const scheduledTime = z.iso.datetime({ offset: true }).describe('RFC 3339 timestamp for scheduled publication');
const nullableScheduledTime = scheduledTime.nullable().describe('RFC 3339 timestamp, or null to cancel scheduled publication.');
const postState = z.enum(['PUBLISHED', 'DRAFT']);
const draftState = postState.default('DRAFT');
const listStates = z.enum(['PUBLISHED', 'DRAFT', 'DELETED']);
const courseStates = z.enum(['ACTIVE', 'ARCHIVED', 'PROVISIONED', 'DECLINED', 'SUSPENDED']);
const pageInput = {
    pageToken: text().optional(),
    pageSize: z.number().int().min(1).max(100).default(50),
    fullData: z.boolean().default(false).describe('If true, return all fields (may be very large)'),
};
const anyObject = z.looseObject({});
const pageOutput = z.object({
    items: z.array(anyObject),
    nextPageToken: z.string().nullable().describe('Pass as pageToken to fetch the next page; null on the last page.'),
});
/** updateMask may only name the fields a patch tool accepts. */
function maskFor(fields) {
    const alternatives = fields.join('|');
    return text()
        .regex(new RegExp('^(' + alternatives + ')(,(' + alternatives + '))*$'))
        .describe('Comma-separated supplied fields: ' + fields.join(','));
}
const readHints = { readOnly: true, idempotent: true };
const createHints = { readOnly: false, destructive: false, idempotent: false };
const patchHints = { readOnly: false, destructive: true, idempotent: true };
const pagedDescription = ' Returns one page as {items, nextPageToken}; continue until nextPageToken is null.';
const patchAssignmentFields = {
    title: text().optional(),
    description: z.string().optional(),
    maxPoints: z.number().min(0).optional(),
    topicId: z.string().optional(),
    dueDate: z.iso.date().describe('YYYY-MM-DD in UTC').optional(),
    dueTime: z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/).describe('HH:MM in UTC; requires dueDate').optional(),
    scheduledTime: nullableScheduledTime.optional(),
    state: postState.optional(),
};
const patchMaterialFields = {
    title: text().optional(),
    description: z.string().optional(),
    topicId: z.string().optional(),
    scheduledTime: nullableScheduledTime.optional(),
    state: postState.optional(),
};
const patchAnnouncementFields = {
    text: text().optional(),
    state: postState.optional(),
    scheduledTime: nullableScheduledTime.optional(),
};
const TOOL_SPECS = [
    {
        name: 'slides_get_presentation',
        title: 'Get Slides presentation',
        description: 'Read a Google Slides presentation by ID, including its slide text and structure.',
        input: { presentationId: text().describe('Google Slides presentation ID') },
        output: anyObject,
        hints: readHints,
    },
    // ── COURSES ──
    {
        name: 'classroom_list_courses',
        title: 'List courses',
        description: 'List Google Classroom courses. Supports filtering by state (ACTIVE, ARCHIVED, PROVISIONED).' + pagedDescription,
        input: { courseStates: z.array(courseStates).optional(), ...pageInput },
        output: pageOutput,
        hints: readHints,
    },
    {
        name: 'classroom_search_courses',
        title: 'Search courses',
        description: 'Search courses by name or section (client-side filter of one page, case-insensitive).' + pagedDescription,
        input: { query: text().describe('String to search for in course name or section'), ...pageInput },
        output: pageOutput,
        hints: readHints,
    },
    {
        name: 'classroom_get_course',
        title: 'Get course',
        description: 'Get full details of a specific course by ID.',
        input: { courseId: text() },
        output: anyObject,
        hints: readHints,
    },
    {
        name: 'classroom_update_course',
        title: 'Update course',
        description: 'Update course fields (name, section, description, room, state). State can be ACTIVE or ARCHIVED.',
        input: {
            courseId: text(),
            name: text().optional(),
            section: z.string().optional(),
            description: z.string().optional(),
            room: z.string().optional(),
            state: z.enum(['ACTIVE', 'ARCHIVED', 'PROVISIONED', 'DECLINED']).optional(),
        },
        output: anyObject,
        hints: patchHints,
    },
    // ── ROSTER ──
    {
        name: 'classroom_list_students',
        title: 'List students',
        description: 'List the students of a course with userId, full name and email address. Requires the roster scopes; run bun run auth once if access is denied.' + pagedDescription,
        input: { courseId: text(), ...pageInput },
        output: pageOutput,
        hints: readHints,
    },
    // ── COURSEWORK ──
    {
        name: 'classroom_get_assignment',
        title: 'Get assignment',
        description: 'Get full details of a specific assignment by ID.',
        input: { courseId: text(), id: text().describe('Assignment (courseWork) ID') },
        output: anyObject,
        hints: readHints,
    },
    {
        name: 'classroom_list_assignments',
        title: 'List assignments',
        description: 'List coursework (assignments/questions) for a course, including drafts by default. Supports filtering by state.' + pagedDescription,
        input: { courseId: text(), courseWorkStates: z.array(listStates).optional(), ...pageInput },
        output: pageOutput,
        hints: readHints,
    },
    {
        name: 'classroom_create_assignment',
        title: 'Create assignment',
        description: 'Create an assignment or question with optional attachments, due date, and topic. Defaults to a draft.',
        input: {
            courseId: text(),
            title: text(),
            description: z.string().optional(),
            workType: z.enum(['ASSIGNMENT', 'SHORT_ANSWER_QUESTION']).default('ASSIGNMENT'),
            state: draftState,
            scheduledTime: scheduledTime.optional(),
            maxPoints: z.number().min(0).optional(),
            dueDate: z.iso.date().describe('YYYY-MM-DD in UTC').optional(),
            dueTime: z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/).describe('HH:MM in UTC (defaults to 23:59 if dueDate is set)').optional(),
            topicId: z.string().optional(),
            attachments: z.array(attachment).max(20).optional(),
        },
        output: anyObject,
        hints: createHints,
    },
    {
        name: 'classroom_patch_assignment',
        title: 'Update assignment',
        description: 'Update specific fields of an existing assignment using updateMask.',
        input: {
            courseId: text(),
            id: text().describe('Assignment ID'),
            updateMask: maskFor(Object.keys(patchAssignmentFields)),
            ...patchAssignmentFields,
        },
        output: anyObject,
        hints: patchHints,
    },
    // ── TOPICS ──
    {
        name: 'classroom_get_topic',
        title: 'Get topic',
        description: 'Get details of a specific topic by ID.',
        input: { courseId: text(), id: text().describe('Topic ID') },
        output: anyObject,
        hints: readHints,
    },
    {
        name: 'classroom_list_topics',
        title: 'List topics',
        description: 'List all topics in a course.' + pagedDescription,
        input: { courseId: text(), ...pageInput },
        output: pageOutput,
        hints: readHints,
    },
    {
        name: 'classroom_create_topic',
        title: 'Create topic',
        description: 'Create a new topic/unit in a course.',
        input: { courseId: text(), name: text() },
        output: anyObject,
        hints: createHints,
    },
    {
        name: 'classroom_patch_topic',
        title: 'Rename topic',
        description: 'Rename or update a topic.',
        input: { courseId: text(), id: text().describe('Topic ID'), name: text() },
        output: anyObject,
        hints: patchHints,
    },
    // ── SUBMISSIONS & MATERIALS ──
    {
        name: 'classroom_list_submissions',
        title: 'List submissions',
        description: 'List student submissions with state, late flag and attachments. Use courseWorkId "-" for all assignments in the course. Set includeStudents to add each student\'s name and email (needs the roster scopes).' + pagedDescription,
        input: {
            courseId: text(),
            courseWorkId: text().describe('Assignment ID or "-" for all assignments'),
            userId: text().describe('Optional student ID or email').optional(),
            states: z.array(z.enum(['NEW', 'CREATED', 'TURNED_IN', 'RETURNED', 'RECLAIMED_BY_STUDENT'])).optional(),
            includeStudents: z.boolean().default(false).describe('Add a student object {fullName, emailAddress} to every submission'),
            ...pageInput,
        },
        output: pageOutput,
        hints: readHints,
    },
    {
        name: 'classroom_get_material',
        title: 'Get material',
        description: 'Get full details of a specific course material by ID.',
        input: { courseId: text(), id: text().describe('Material ID') },
        output: anyObject,
        hints: readHints,
    },
    {
        name: 'classroom_list_materials',
        title: 'List materials',
        description: 'List all non-graded materials for a course, including drafts by default.' + pagedDescription,
        input: {
            courseId: text(),
            courseWorkMaterialStates: z.array(listStates).describe('PUBLISHED, DRAFT or DELETED').optional(),
            ...pageInput,
        },
        output: pageOutput,
        hints: readHints,
    },
    {
        name: 'classroom_create_material',
        title: 'Create material',
        description: 'Create a study material post with optional attachments and topic. Defaults to a draft.',
        input: {
            courseId: text(),
            state: draftState,
            title: text(),
            description: z.string().optional(),
            topicId: z.string().optional(),
            scheduledTime: scheduledTime.optional(),
            attachments: z.array(attachment).max(20).optional(),
        },
        output: anyObject,
        hints: createHints,
    },
    {
        name: 'classroom_patch_material',
        title: 'Update material',
        description: 'Update fields of an existing material post.',
        input: {
            courseId: text(),
            id: text(),
            updateMask: maskFor(Object.keys(patchMaterialFields)),
            ...patchMaterialFields,
        },
        output: anyObject,
        hints: patchHints,
    },
    // ── ANNOUNCEMENTS ──
    {
        name: 'classroom_list_announcements',
        title: 'List announcements',
        description: 'List announcements for a course, including drafts by default.' + pagedDescription,
        input: { courseId: text(), announcementStates: z.array(listStates).optional(), ...pageInput },
        output: pageOutput,
        hints: readHints,
    },
    {
        name: 'classroom_post_announcement',
        title: 'Post announcement',
        description: 'Post an announcement to the course stream. Defaults to a draft.',
        input: { courseId: text(), text: text(), state: draftState, scheduledTime: scheduledTime.optional() },
        output: anyObject,
        hints: createHints,
    },
    {
        name: 'classroom_patch_announcement',
        title: 'Update announcement',
        description: 'Edit an existing announcement.',
        input: {
            courseId: text(),
            id: text(),
            updateMask: maskFor(Object.keys(patchAnnouncementFields)),
            ...patchAnnouncementFields,
        },
        output: anyObject,
        hints: patchHints,
    },
    // ── DRIVE ──
    {
        name: 'drive_upload_file',
        title: 'Upload file to Drive',
        description: 'Upload a base64-encoded file to Google Drive. Returns the Drive file ID and URL.',
        input: {
            name: text(),
            mimeType: z.string().max(127).regex(/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/).default('application/octet-stream'),
            base64Content: z.string().max(6990508).regex(/^[A-Za-z0-9+/=]+$/),
        },
        output: z.looseObject({ id: z.string().optional(), name: z.string().optional(), webViewLink: z.string().optional() }),
        hints: createHints,
    },
    {
        name: 'drive_download_file',
        title: 'Download Drive file',
        description: 'Download a Drive file (for example a submission attachment) into a local directory. Returns the saved path and size. Fails if the file already exists.',
        input: { fileId: text().describe('Drive file ID'), directory: text().describe('Absolute path of an existing local directory') },
        output: z.object({ path: z.string(), size: z.number() }),
        hints: { readOnly: false, destructive: false, idempotent: false },
    },
];
export class GoogleClassroomServer {
    server;
    classroom;
    drive;
    slides;
    constructor() {
        this.server = new McpServer({ name: 'google-classroom-mcp', version: '3.0.0-beta.1' }, { capabilities: { logging: {} }, instructions: SERVER_INSTRUCTIONS });
        this.registerTools();
    }
    async initApis() {
        if (!this.classroom || !this.drive || !this.slides) {
            const auth = loadAuthClient();
            this.classroom = google.classroom({ version: 'v1', auth });
            this.drive = google.drive({ version: 'v3', auth });
            this.slides = google.slides({ version: 'v1', auth });
        }
        return { classroom: this.classroom, drive: this.drive, slides: this.slides };
    }
    registerTools() {
        for (const spec of TOOL_SPECS) {
            this.server.registerTool(spec.name, {
                title: spec.title,
                description: spec.description,
                inputSchema: z.strictObject(spec.input),
                outputSchema: spec.output,
                annotations: {
                    title: spec.title,
                    readOnlyHint: spec.hints.readOnly,
                    destructiveHint: spec.hints.destructive,
                    idempotentHint: spec.hints.idempotent,
                    openWorldHint: true,
                },
            }, async (args, extra) => this.callTool(spec.name, args, this.reporterFor(spec.name, extra)));
        }
    }
    /** Sends MCP log messages and, when the client asked for progress, progress notifications. */
    reporterFor(tool, extra) {
        const progressToken = extra?._meta?.progressToken;
        return {
            progress: async (done, total) => {
                if (progressToken === undefined)
                    return;
                await extra.sendNotification({
                    method: 'notifications/progress',
                    params: { progressToken, progress: done, ...(total ? { total } : {}) },
                }).catch(() => { });
            },
            log: async (level, message) => {
                await this.server.sendLoggingMessage({ level, logger: tool, data: message }).catch(() => { });
            },
        };
    }
    async callTool(name, args, reporter) {
        const fail = (message) => ({ content: [{ type: 'text', text: message }], isError: true });
        if (name === 'classroom_update_course' && Object.keys(args).length === 1)
            return fail('Supply at least one course field to change.');
        const patch = name.startsWith('classroom_patch_') && args.updateMask;
        if (patch) {
            const fields = String(args.updateMask).split(',');
            if (new Set(fields).size !== fields.length || fields.some(field => args[field] === undefined)) {
                return fail('Each updateMask field must be supplied exactly once. Use an empty string to clear a supported text field.');
            }
        }
        if (args.dueTime && !args.dueDate)
            return fail('dueTime requires dueDate; both use UTC.');
        if (patch && args.dueTime && !String(args.updateMask).split(',').includes('dueTime'))
            return fail('Include dueTime in updateMask when supplying it.');
        if (args.scheduledTime && args.state === 'PUBLISHED')
            return fail('Scheduled posts must be DRAFT.');
        for (const item of (args.attachments || [])) {
            if (['link', 'form'].includes(item.type)) {
                try {
                    if (!['http:', 'https:'].includes(new URL(item.idOrUrl).protocol))
                        return fail('Attachment links must use HTTP or HTTPS.');
                }
                catch {
                    return fail('Attachment link is invalid.');
                }
            }
        }
        if (name === 'drive_upload_file') {
            const content = args.base64Content;
            const buffer = Buffer.from(content, 'base64');
            if (buffer.length > 5 * 1024 * 1024 || buffer.toString('base64') !== content)
                return fail('File must be canonical base64 and at most 5 MiB.');
        }
        let apis;
        try {
            apis = await this.initApis();
        }
        catch {
            return fail('OAuth is unavailable. Run bun run auth and check credential/token file paths and permissions.');
        }
        try {
            return await this.handleToolCall(apis.classroom, apis.drive, apis.slides, name, args, reporter);
        }
        catch (error) {
            const status = Number(error.response?.status || error.code);
            const reason = status === 401 ? 'OAuth expired; run bun run auth.'
                : status === 403 ? 'Access denied. Check scopes (run bun run auth if new scopes were added), course role and the Google project that created the post.'
                    : status === 404 ? 'Resource not found or inaccessible.'
                        : status === 400 ? 'Google rejected these arguments or this state change.'
                            : status === 429 ? 'Google rate limit reached.' : 'Google request failed.';
            const readOnly = /_(list|get|search)_/.test(name);
            await reporter.log('error', reason);
            return fail(reason + (readOnly ? '' : ' Verify the target before retrying; the write may have succeeded.'));
        }
    }
    // ─── HELPER: map attachment descriptors to Classroom API material format ───
    mapAttachments(attachments) {
        return attachments.map(att => {
            switch (att.type) {
                case 'driveFile': return { driveFile: { driveFile: { id: att.idOrUrl } } };
                case 'link': return { link: { url: att.idOrUrl } };
                case 'youtubeVideo': return { youtubeVideo: { id: att.idOrUrl } };
                case 'form': return { form: { formUrl: att.idOrUrl } };
                default: return att;
            }
        });
    }
    // ─── HELPER: parse "YYYY-MM-DD" and optional "HH:MM" into API date/time ───
    parseDueDateTime(dueDate, dueTime) {
        if (!dueDate)
            return {};
        const [year, month, day] = dueDate.split('-').map(Number);
        const [hours, minutes] = (dueTime || '23:59').split(':').map(Number);
        return {
            dueDate: { year, month, day },
            dueTime: { hours, minutes, seconds: 0, nanos: 0 },
        };
    }
    // ─── HELPER: read every roster page (at most 50 pages of 100 students) ───
    async loadRoster(classroom, courseId) {
        const roster = new Map();
        let pageToken;
        for (let page = 0; page < 50; page++) {
            const r = await classroom.courses.students.list({
                courseId,
                pageSize: 100,
                pageToken,
                fields: 'students(userId,profile(name(fullName),emailAddress)),nextPageToken',
            });
            for (const student of r.data.students ?? []) {
                roster.set(student.userId, { fullName: student.profile?.name?.fullName, emailAddress: student.profile?.emailAddress });
            }
            pageToken = r.data.nextPageToken ?? undefined;
            if (!pageToken)
                break;
        }
        return roster;
    }
    // ─── TOOL DISPATCH ────────────────────────────────────────────────────────
    async handleToolCall(classroom, drive, slides, name, args, reporter) {
        const ok = (data) => ({
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            structuredContent: JSON.parse(JSON.stringify(data)),
        });
        switch (name) {
            case 'slides_get_presentation': {
                const r = await slides.presentations.get({ presentationId: args.presentationId });
                return ok(r.data);
            }
            // ── COURSES ────────────────────────────────────────────────────────
            case 'classroom_list_courses': {
                const r = await classroom.courses.list({
                    courseStates: args.courseStates,
                    pageSize: args.pageSize ?? 50,
                    pageToken: args.pageToken,
                    fields: args.fullData
                        ? undefined
                        : 'courses(id,name,section,courseState,enrollmentCode,alternateLink,ownerId,updateTime),nextPageToken',
                });
                return ok({ items: r.data.courses ?? [], nextPageToken: r.data.nextPageToken ?? null });
            }
            case 'classroom_search_courses': {
                const r = await classroom.courses.list({ pageSize: args.pageSize ?? 50, pageToken: args.pageToken, fields: args.fullData ? undefined : 'courses(id,name,section,courseState),nextPageToken' });
                const q = args.query.toLowerCase();
                const filtered = (r.data.courses ?? []).filter(c => c.name?.toLowerCase().includes(q) ||
                    c.section?.toLowerCase().includes(q));
                return ok({ items: filtered, nextPageToken: r.data.nextPageToken ?? null });
            }
            case 'classroom_get_course': {
                const r = await classroom.courses.get({ id: args.courseId });
                return ok(r.data);
            }
            case 'classroom_update_course': {
                const body = {};
                const maskFields = [];
                if (args.name !== undefined) {
                    body.name = args.name;
                    maskFields.push('name');
                }
                if (args.section !== undefined) {
                    body.section = args.section;
                    maskFields.push('section');
                }
                if (args.description !== undefined) {
                    body.descriptionHeading = args.description;
                    maskFields.push('descriptionHeading');
                }
                if (args.room !== undefined) {
                    body.room = args.room;
                    maskFields.push('room');
                }
                if (args.state !== undefined) {
                    body.courseState = args.state;
                    maskFields.push('courseState');
                }
                const r = await classroom.courses.patch({
                    id: args.courseId,
                    updateMask: maskFields.join(','),
                    requestBody: body,
                });
                return ok(r.data);
            }
            // ── COURSEWORK ─────────────────────────────────────────────────────
            case 'classroom_list_students': {
                const r = await classroom.courses.students.list({
                    courseId: args.courseId,
                    pageSize: args.pageSize ?? 50,
                    pageToken: args.pageToken,
                    fields: args.fullData
                        ? undefined
                        : 'students(courseId,userId,profile(id,name(fullName),emailAddress)),nextPageToken',
                });
                return ok({ items: r.data.students ?? [], nextPageToken: r.data.nextPageToken ?? null });
            }
            case 'classroom_get_assignment': {
                const r = await classroom.courses.courseWork.get({
                    courseId: args.courseId,
                    id: args.id,
                });
                return ok(r.data);
            }
            case 'classroom_list_assignments': {
                const r = await classroom.courses.courseWork.list({
                    courseId: args.courseId,
                    courseWorkStates: args.courseWorkStates ?? ['PUBLISHED', 'DRAFT'],
                    pageSize: args.pageSize ?? 50,
                    pageToken: args.pageToken,
                    fields: args.fullData
                        ? undefined
                        : 'courseWork(id,title,workType,state,maxPoints,dueDate,dueTime,scheduledTime,topicId,creationTime,updateTime),nextPageToken',
                });
                return ok({ items: r.data.courseWork ?? [], nextPageToken: r.data.nextPageToken ?? null });
            }
            case 'classroom_create_assignment': {
                const body = {
                    title: args.title,
                    description: args.description,
                    workType: args.workType ?? 'ASSIGNMENT',
                    state: args.scheduledTime ? 'DRAFT' : (args.state ?? 'DRAFT'),
                    scheduledTime: args.scheduledTime,
                    maxPoints: args.maxPoints,
                    topicId: args.topicId,
                    ...this.parseDueDateTime(args.dueDate, args.dueTime),
                };
                if (args.attachments?.length) {
                    body.materials = this.mapAttachments(args.attachments);
                }
                const r = await classroom.courses.courseWork.create({
                    courseId: args.courseId,
                    requestBody: body,
                });
                return ok(r.data);
            }
            case 'classroom_patch_assignment': {
                const body = {};
                if (args.title !== undefined)
                    body.title = args.title;
                if (args.description !== undefined)
                    body.description = args.description;
                if (args.maxPoints !== undefined)
                    body.maxPoints = args.maxPoints;
                if (args.topicId !== undefined)
                    body.topicId = args.topicId;
                if (args.state !== undefined)
                    body.state = args.state;
                if (args.scheduledTime != null)
                    body.scheduledTime = args.scheduledTime;
                if (args.dueDate) {
                    Object.assign(body, this.parseDueDateTime(args.dueDate, args.dueTime));
                }
                const r = await classroom.courses.courseWork.patch({
                    courseId: args.courseId,
                    id: args.id,
                    updateMask: args.updateMask,
                    requestBody: body,
                });
                return ok(r.data);
            }
            // ── TOPICS ─────────────────────────────────────────────────────────
            case 'classroom_get_topic': {
                const r = await classroom.courses.topics.get({
                    courseId: args.courseId,
                    id: args.id,
                });
                return ok(r.data);
            }
            case 'classroom_list_topics': {
                const r = await classroom.courses.topics.list({ courseId: args.courseId, pageToken: args.pageToken, pageSize: args.pageSize ?? 50 });
                return ok({ items: r.data.topic ?? [], nextPageToken: r.data.nextPageToken ?? null });
            }
            case 'classroom_create_topic': {
                const r = await classroom.courses.topics.create({
                    courseId: args.courseId,
                    requestBody: { name: args.name },
                });
                return ok(r.data);
            }
            case 'classroom_patch_topic': {
                const r = await classroom.courses.topics.patch({
                    courseId: args.courseId,
                    id: args.id,
                    updateMask: 'name',
                    requestBody: { name: args.name },
                });
                return ok(r.data);
            }
            // ── MATERIALS ──────────────────────────────────────────────────────
            case 'classroom_get_material': {
                const r = await classroom.courses.courseWorkMaterials.get({
                    courseId: args.courseId,
                    id: args.id,
                });
                return ok(r.data);
            }
            case 'classroom_list_materials': {
                const r = await classroom.courses.courseWorkMaterials.list({
                    courseId: args.courseId,
                    courseWorkMaterialStates: args.courseWorkMaterialStates ?? ['PUBLISHED', 'DRAFT'],
                    pageToken: args.pageToken,
                    pageSize: args.pageSize ?? 50,
                    fields: args.fullData
                        ? undefined
                        : 'courseWorkMaterial(id,title,description,topicId,state,scheduledTime,creationTime,updateTime),nextPageToken',
                });
                return ok({ items: r.data.courseWorkMaterial ?? [], nextPageToken: r.data.nextPageToken ?? null });
            }
            case 'classroom_create_material': {
                const body = {
                    title: args.title,
                    description: args.description,
                    topicId: args.topicId,
                    state: args.scheduledTime ? 'DRAFT' : (args.state ?? 'DRAFT'),
                    scheduledTime: args.scheduledTime,
                };
                if (args.attachments?.length) {
                    body.materials = this.mapAttachments(args.attachments);
                }
                const r = await classroom.courses.courseWorkMaterials.create({
                    courseId: args.courseId,
                    requestBody: body,
                });
                return ok(r.data);
            }
            case 'classroom_patch_material': {
                const body = {};
                if (args.title !== undefined)
                    body.title = args.title;
                if (args.description !== undefined)
                    body.description = args.description;
                if (args.topicId !== undefined)
                    body.topicId = args.topicId;
                if (args.state !== undefined)
                    body.state = args.state;
                if (args.scheduledTime != null)
                    body.scheduledTime = args.scheduledTime;
                const r = await classroom.courses.courseWorkMaterials.patch({
                    courseId: args.courseId,
                    id: args.id,
                    updateMask: args.updateMask,
                    requestBody: body,
                });
                return ok(r.data);
            }
            // ── ANNOUNCEMENTS ──────────────────────────────────────────────────
            case 'classroom_list_announcements': {
                const r = await classroom.courses.announcements.list({
                    courseId: args.courseId,
                    pageToken: args.pageToken,
                    announcementStates: args.announcementStates ?? ['PUBLISHED', 'DRAFT'],
                    pageSize: args.pageSize ?? 50,
                    fields: args.fullData
                        ? undefined
                        : 'announcements(id,text,state,scheduledTime,creationTime,updateTime),nextPageToken',
                });
                return ok({ items: r.data.announcements ?? [], nextPageToken: r.data.nextPageToken ?? null });
            }
            case 'classroom_post_announcement': {
                const r = await classroom.courses.announcements.create({
                    courseId: args.courseId,
                    requestBody: {
                        text: args.text,
                        state: args.scheduledTime ? 'DRAFT' : (args.state ?? 'DRAFT'),
                        scheduledTime: args.scheduledTime,
                    },
                });
                return ok(r.data);
            }
            case 'classroom_patch_announcement': {
                const r = await classroom.courses.announcements.patch({
                    courseId: args.courseId,
                    id: args.id,
                    updateMask: args.updateMask,
                    requestBody: { text: args.text, state: args.state, scheduledTime: args.scheduledTime ?? undefined },
                });
                return ok(r.data);
            }
            // ── DRIVE & ATTACHMENTS ────────────────────────────────────────────
            case 'classroom_list_submissions': {
                const r = await classroom.courses.courseWork.studentSubmissions.list({
                    courseId: args.courseId,
                    courseWorkId: args.courseWorkId,
                    userId: args.userId,
                    states: args.states,
                    pageSize: args.pageSize ?? 50,
                    pageToken: args.pageToken,
                    fields: args.fullData
                        ? undefined
                        : 'studentSubmissions(id,courseWorkId,userId,state,late,updateTime,alternateLink,assignmentSubmission),nextPageToken',
                });
                const submissions = r.data.studentSubmissions ?? [];
                if (!args.includeStudents)
                    return ok({ items: submissions, nextPageToken: r.data.nextPageToken ?? null });
                const roster = await this.loadRoster(classroom, args.courseId);
                const items = submissions.map(submission => ({ ...submission, student: roster.get(submission.userId ?? '') ?? null }));
                return ok({ items, nextPageToken: r.data.nextPageToken ?? null });
            }
            case 'drive_download_file': {
                if (!path.isAbsolute(args.directory) || !fs.statSync(args.directory).isDirectory()) {
                    throw new Error('directory must be an absolute path to an existing directory.');
                }
                const meta = await drive.files.get({ fileId: args.fileId, fields: 'name,size' });
                const total = Number(meta.data.size) || undefined;
                const destination = path.join(args.directory, path.basename(meta.data.name || args.fileId));
                const r = await drive.files.get({ fileId: args.fileId, alt: 'media' }, { responseType: 'stream' });
                const source = r.data;
                let received = 0;
                source.on('data', (chunk) => {
                    received += chunk.length;
                    void reporter.progress(received, total);
                });
                await pipeline(source, fs.createWriteStream(destination, { flags: 'wx' }));
                const size = fs.statSync(destination).size;
                await reporter.log('info', `Downloaded ${size} bytes.`);
                return ok({ path: destination, size });
            }
            case 'drive_upload_file': {
                const buffer = Buffer.from(args.base64Content, 'base64');
                const mimeType = args.mimeType ?? 'application/octet-stream';
                const r = await drive.files.create({
                    requestBody: { name: args.name, mimeType },
                    media: { mimeType, body: Readable.from(buffer) },
                    fields: 'id,name,webViewLink',
                }, {
                    onUploadProgress: (event) => { void reporter.progress(event.bytesRead, buffer.length); },
                });
                await reporter.log('info', `Uploaded ${buffer.length} bytes.`);
                return ok(r.data);
            }
            default:
                throw new Error(`Tool not implemented: ${name}`);
        }
    }
    async run(transport = new StdioServerTransport()) {
        await this.server.connect(transport);
        console.error('Google Classroom MCP ready.');
    }
}
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
    new GoogleClassroomServer().run().catch(() => {
        console.error('MCP startup failed.');
        process.exitCode = 1;
    });
}
//# sourceMappingURL=index.js.map