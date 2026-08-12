import {
    App,
    Plugin,
    PluginSettingTab,
    Setting,
    WorkspaceLeaf,
    ItemView,
    MarkdownView,
    MarkdownRenderer,
    TFile,
    Notice,
    setIcon,
    AbstractInputSuggest
} from "obsidian";

// Types
export interface RawCard {
    id: string; // Transient ID: e.g. "c-0", "c-1" (only in-memory, never saved to file)
    level: number; // 1 to 6
    content: string; // The entire raw card text (exactly as the user types it)
}

export interface Card extends RawCard {
    parentId: string | null;
    children: Card[];
}

interface BranchWritingSettings {
    showSectionNumbers: boolean;
}

// Helper: Native link autocomplete suggest modal for standard textareas
export class LinkSuggest extends AbstractInputSuggest<TFile> {
    textInputEl: HTMLTextAreaElement;

    constructor(app: App, textInputEl: HTMLTextAreaElement) {
        super(app, textInputEl as any);
        this.textInputEl = textInputEl;
    }

    getSuggestions(query: string): TFile[] {
        const value = this.textInputEl.value;
        const cursor = this.textInputEl.selectionStart;
        if (cursor === null) return [];
        
        const beforeCursor = value.substring(0, cursor);
        const triggerIndex = beforeCursor.lastIndexOf("[[");
        if (triggerIndex === -1) return [];
        
        const closingIndex = beforeCursor.indexOf("]]", triggerIndex);
        if (closingIndex !== -1 && closingIndex < cursor) return [];
        
        const linkQuery = beforeCursor.substring(triggerIndex + 2).toLowerCase();
        const files = this.app.vault.getMarkdownFiles();
        
        return files.filter(file => {
            return file.basename.toLowerCase().includes(linkQuery);
        }).slice(0, 15); // Show up to 15 matching notes
    }

    renderSuggestion(file: TFile, el: HTMLElement) {
        el.setText(file.basename);
    }

    selectSuggestion(file: TFile) {
        const value = this.textInputEl.value;
        const cursor = this.textInputEl.selectionStart;
        if (cursor === null) return;
        
        const beforeCursor = value.substring(0, cursor);
        const afterCursor = value.substring(cursor);
        const triggerIndex = beforeCursor.lastIndexOf("[[");
        
        if (triggerIndex !== -1) {
            const replacedBefore = beforeCursor.substring(0, triggerIndex) + `[[${file.basename}]]`;
            this.textInputEl.value = replacedBefore + afterCursor;
            const newCursorPos = replacedBefore.length;
            this.textInputEl.setSelectionRange(newCursorPos, newCursorPos);
            // Trigger input event so card height expands automatically to fit the new link
            this.textInputEl.dispatchEvent(new Event("input"));
        }
        
        this.close();
    }
}

const DEFAULT_SETTINGS: BranchWritingSettings = {
    showSectionNumbers: false
};

export const VIEW_TYPE_BRANCH_WRITING = "branch-writing-view";

// Helper: Extract YAML Frontmatter from markdown content
export function extractFrontmatter(markdown: string): { frontmatter: string; content: string; branchLevels: number[] | null } {
    if (!markdown.startsWith("---\n") && !markdown.startsWith("---\r\n")) {
        return { frontmatter: "", content: markdown, branchLevels: null };
    }
    const lines = markdown.split(/\r?\n/);
    let endIdx = -1;
    for (let i = 1; i < lines.length; i++) {
        if (lines[i].trim() === "---") {
            endIdx = i;
            break;
        }
    }
    if (endIdx === -1) {
        return { frontmatter: "", content: markdown, branchLevels: null };
    }
    const frontmatterLines = lines.slice(0, endIdx + 1);
    const content = lines.slice(endIdx + 1).join("\n");
    
    // Find branch-levels property in frontmatter (supports both inline [1, 2] and multiline - 1)
    let branchLevels: number[] | null = null;
    let inBranchLevels = false;
    const foundLevels: number[] = [];

    for (const line of frontmatterLines) {
        const trimmed = line.trim();
        
        // 1. Check inline format: branch-levels: [1, 2, 3]
        const inlineMatch = trimmed.match(/^branch-levels:\s*\[(.*)\]/);
        if (inlineMatch) {
            branchLevels = inlineMatch[1].split(",")
                .map(n => parseInt(n.trim(), 10))
                .filter(n => !isNaN(n));
            break;
        }
        
        // 2. Check start of multiline format
        if (trimmed === "branch-levels:") {
            inBranchLevels = true;
            branchLevels = foundLevels;
            continue;
        }
        
        if (inBranchLevels) {
            const isNewKey = /^[a-zA-Z0-9_-]+:/.test(trimmed);
            const isClosing = trimmed === "---";
            if (isNewKey || isClosing) {
                inBranchLevels = false;
            } else {
                // Check if it's a list item: - 1
                const itemMatch = trimmed.match(/^-\s*([1-9][0-9]*)/);
                if (itemMatch) {
                    foundLevels.push(parseInt(itemMatch[1], 10));
                }
            }
        }
    }

    const frontmatter = frontmatterLines.join("\n") + "\n";
    return { frontmatter, content, branchLevels };
}

// Helper: Insert/Update levels in frontmatter
export function updateFrontmatterLevels(frontmatter: string, levels: number[]): string {
    const levelsStr = `branch-levels: [${levels.join(", ")}]`;
    
    if (!frontmatter) {
        return `---\n${levelsStr}\n---\n`;
    }
    
    const lines = frontmatter.split(/\r?\n/);
    const newLines: string[] = [];
    let skipping = false;
    
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        
        if (trimmed.startsWith("branch-levels:")) {
            skipping = true;
            continue;
        }
        
        if (skipping) {
            // Stop skipping when we hit another YAML property key or the closing delimiter
            const isNewKey = /^[a-zA-Z0-9_-]+:/.test(trimmed);
            const isClosing = trimmed === "---" && i > 0;
            
            if (isNewKey || isClosing) {
                skipping = false;
            } else {
                // Skip the multiline list items or blank lines belonging to branch-levels
                continue;
            }
        }
        
        newLines.push(line);
    }
    
    // Insert new branch-levels line right before the closing ---
    const closingIdx = newLines.findIndex((l, idx) => l.trim() === "---" && idx > 0);
    if (closingIdx !== -1) {
        newLines.splice(closingIdx, 0, levelsStr);
    } else {
        newLines.splice(newLines.length - 2, 0, levelsStr);
    }
    
    return newLines.join("\n");
}

// Helper: Split markdown content into logical cards/blocks, ignoring empty lines inside codeblocks and callouts, and treating --- as delimiters
export function splitMarkdownIntoBlocks(markdown: string): string[] {
    const lines = markdown.split(/\r?\n/);
    const blocks: string[] = [];
    let currentBlock: string[] = [];
    let insideCodeBlock = false;
    
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        
        // Toggle code block state (matches standard ``` or > ``` inside callouts)
        if (/^>?\s*```/.test(trimmed)) {
            insideCodeBlock = !insideCodeBlock;
        }
        
        if (!insideCodeBlock && (trimmed === "" || trimmed === "---")) {
            if (currentBlock.length > 0) {
                blocks.push(currentBlock.join("\n"));
                currentBlock = [];
            }
        } else {
            // Keep empty lines if inside a code block, or if we have content in progress
            if (trimmed !== "" || insideCodeBlock || currentBlock.length > 0) {
                currentBlock.push(line);
            }
        }
    }
    
    if (currentBlock.length > 0) {
        blocks.push(currentBlock.join("\n"));
    }
    
    return blocks.map(b => b.trim()).filter(b => b.length > 0);
}

// Helper: Parse linear headings/blocks into card structures
export function parseMarkdown(markdown: string, branchLevels: number[] | null = null): { cards: RawCard[] } {
    const blocks = splitMarkdownIntoBlocks(markdown);
    const cards: RawCard[] = [];

    // 1. If we have branchLevels from YAML, map levels to blocks
    if (branchLevels && branchLevels.length > 0) {
        for (let i = 0; i < blocks.length; i++) {
            const level = branchLevels[i] || 1;
            cards.push({
                id: `c-${i}`,
                level,
                content: blocks[i]
            });
        }
        return { cards };
    }

    // 2. Fallback 1: Split cards by legacy level comments if they exist
    const hasLevelComments = /<!--\s*level:\s*[1-6]\s*-->/.test(markdown);
    if (hasLevelComments) {
        const regex = /\r?\n?<!--\s*level:\s*([1-6])\s*-->/g;
        let lastIndex = 0;
        let match;

        while ((match = regex.exec(markdown)) !== null) {
            const level = parseInt(match[1], 10);
            const cardContent = markdown.substring(lastIndex, match.index).trim();
            cards.push({
                id: "", 
                level,
                content: cardContent
            });
            lastIndex = regex.lastIndex;
        }

        const remaining = markdown.substring(lastIndex).trim();
        if (remaining) {
            cards.push({
                id: "", 
                level: 1,
                content: remaining
            });
        }

        for (let i = 0; i < cards.length; i++) {
            cards[i].id = `c-${i}`;
        }
        return { cards };
    }

    // 3. Fallback 2: Check if the note contains standard markdown headings
    const hasHeadings = /^(#{1,6})\s+/m.test(markdown);
    if (hasHeadings) {
        const lines = markdown.split(/\r?\n/);
        let currentCard: RawCard | null = null;
        let introLines: string[] = [];

        const headingRegex = /^(#{1,6})\s+(.*)$/;

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const match = line.match(headingRegex);

            if (match) {
                if (currentCard) {
                    currentCard.content = currentCard.content.trim();
                    cards.push(currentCard);
                } else if (introLines.length > 0) {
                    const bodyText = introLines.join("\n").trim();
                    if (bodyText) {
                        const subBlocks = splitMarkdownIntoBlocks(bodyText);
                        for (const block of subBlocks) {
                            cards.push({
                                id: "",
                                level: 1,
                                content: block
                            });
                        }
                    }
                    introLines = [];
                }

                const level = match[1].length;
                currentCard = {
                    id: "",
                    level,
                    content: line
                };
            } else {
                if (currentCard) {
                    currentCard.content += (currentCard.content ? "\n" : "") + line;
                } else {
                    introLines.push(line);
                }
            }
        }

        if (currentCard) {
            currentCard.content = currentCard.content.trim();
            cards.push(currentCard);
        } else if (introLines.length > 0) {
            const bodyText = introLines.join("\n").trim();
            if (bodyText) {
                const subBlocks = splitMarkdownIntoBlocks(bodyText);
                for (const block of subBlocks) {
                    cards.push({
                        id: "",
                        level: 1,
                        content: block
                    });
                }
            }
        }

        for (let i = 0; i < cards.length; i++) {
            cards[i].id = `c-${i}`;
        }
        return { cards };
    } else {
        // Fallback 3: No headings or comments: Split using our smart blocks parser
        for (let i = 0; i < blocks.length; i++) {
            cards.push({
                id: `c-${i}`,
                level: 1,
                content: blocks[i]
            });
        }
        return { cards };
    }
}

// Helper: Serialize cards back to clean, neutral Markdown without level tags in body
export function serializeMarkdown(cards: RawCard[]): string {
    if (cards.length === 0) return "";
    return cards.map(card => card.content).join("\n\n") + "\n";
}

// Helper: Extract first line of content as title
export function getCardTitle(content: string): string {
    const firstLine = content.split("\n")[0] || "";
    return firstLine.replace(/^(#{1,6})\s+/, "").trim();
}

// Helper: Compute block range (including descendants)
export function getBlockRange(cards: RawCard[], index: number): { start: number, end: number } {
    const start = index;
    const level = cards[index].level;
    let end = index + 1;
    while (end < cards.length && cards[end].level > level) {
        end++;
    }
    return { start, end };
}

// Helper: Drag-and-Drop Move Logic
export function moveCardDragAndDrop(
    cards: RawCard[],
    draggedId: string,
    targetId: string,
    position: "top" | "bottom" | "middle"
): RawCard[] {
    if (draggedId === targetId) return cards;

    const dragIndex = cards.findIndex(c => c.id === draggedId);
    const targetIndex = cards.findIndex(c => c.id === targetId);
    if (dragIndex === -1 || targetIndex === -1) return cards;

    const dragBlock = getBlockRange(cards, dragIndex);
    if (targetIndex >= dragBlock.start && targetIndex < dragBlock.end) {
        new Notice("Cannot drag a card into its own sub-branch.");
        return cards;
    }

    const newCards = [...cards];
    const draggedItems = newCards.splice(dragBlock.start, dragBlock.end - dragBlock.start);

    const adjTargetIndex = newCards.findIndex(c => c.id === targetId);
    if (adjTargetIndex === -1) return cards;

    const targetLevel = newCards[adjTargetIndex].level;
    const oldLevel = draggedItems[0].level;
    let newLevel = targetLevel;
    if (position === "middle") {
        newLevel = targetLevel + 1;
    }
    const levelOffset = newLevel - oldLevel;

    // Shift parent and all child cards by the same level offset
    for (let i = 0; i < draggedItems.length; i++) {
        draggedItems[i].level = Math.max(1, draggedItems[i].level + levelOffset);
    }

    if (position === "top") {
        newCards.splice(adjTargetIndex, 0, ...draggedItems);
    } else if (position === "bottom") {
        const targetBlock = getBlockRange(newCards, adjTargetIndex);
        newCards.splice(targetBlock.end, 0, ...draggedItems);
    } else { // "middle"
        const targetBlock = getBlockRange(newCards, adjTargetIndex);
        newCards.splice(targetBlock.end, 0, ...draggedItems);
    }

    // Re-assign IDs based on new indices
    for (let i = 0; i < newCards.length; i++) {
        newCards[i].id = `c-${i}`;
    }

    return newCards;
}

// Main Plugin Class
export default class BranchWritingPlugin extends Plugin {
    settings: BranchWritingSettings;

    async onload() {
        await this.loadSettings();

        // Register custom view
        this.registerView(
            VIEW_TYPE_BRANCH_WRITING,
            (leaf) => new BranchWritingView(leaf, this)
        );

        // Add Ribbon Icon
        this.addRibbonIcon("network", "Open DIVERNODE", () => {
            const activeFile = this.app.workspace.getActiveFile();
            if (activeFile) {
                this.openBranchWritingView(activeFile, false);
            } else {
                new Notice("No active file to display in DIVERNODE.");
            }
        });

        // Register commands
        this.addCommand({
            id: "open-branch-writing",
            name: "Open DIVERNODE",
            callback: () => {
                const activeFile = this.app.workspace.getActiveFile();
                if (activeFile) {
                    this.openBranchWritingView(activeFile, false);
                } else {
                    new Notice("No active file to open.");
                }
            }
        });

        this.addCommand({
            id: "open-branch-writing-right",
            name: "Open DIVERNODE to the Right",
            callback: () => {
                const activeFile = this.app.workspace.getActiveFile();
                if (activeFile) {
                    this.openBranchWritingView(activeFile, true);
                } else {
                    new Notice("No active file to open.");
                }
            }
        });

        // Revert Command: Strip all legacy/comment IDs from the active file
        this.addCommand({
            id: "strip-branch-ids",
            name: "Revert: Strip DIVERNODE IDs/Tags from File",
            callback: async () => {
                const activeFile = this.app.workspace.getActiveFile();
                if (!activeFile) {
                    new Notice("No active file to clean.");
                    return;
                }
                const content = await this.app.vault.read(activeFile);
                if (!content) return;
                
                const { frontmatter, content: cleanContent } = extractFrontmatter(content);
                
                // Remove branch-levels line
                const lines = frontmatter.split(/\r?\n/);
                const filteredLines = lines.filter(l => !l.trim().startsWith("branch-levels:"));
                let cleanedFrontmatter = filteredLines.join("\n");
                if (cleanedFrontmatter.trim() === "---" || cleanedFrontmatter.replace(/\r?\n/g, "").trim() === "------") {
                    cleanedFrontmatter = "";
                }

                // Remove inline comments
                let bodyText = cleanContent.replace(/\s*<!--\s*id:\s*[a-zA-Z0-9-]+\s*-->/g, "");
                bodyText = bodyText.replace(/\s*<!--\s*level:\s*[1-6]\s*-->/g, "");

                await this.app.vault.modify(activeFile, cleanedFrontmatter + bodyText);
                new Notice("Removed all DIVERNODE markup from active file.");

                const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_BRANCH_WRITING);
                for (const l of leaves) {
                    const branchView = l.view as BranchWritingView;
                    if (branchView.file === activeFile) {
                        l.detach();
                    }
                }
            }
        });

        // Revert Command 2: Convert entire note to normal flat paragraphs (Strip levels and headings)
        this.addCommand({
            id: "convert-to-paragraphs",
            name: "Convert Note to Normal Paragraphs (Flatten Outline)",
            callback: async () => {
                const activeFile = this.app.workspace.getActiveFile();
                if (!activeFile) {
                    new Notice("No active file to convert.");
                    return;
                }
                const content = await this.app.vault.read(activeFile);
                
                // Separate YAML frontmatter
                const { frontmatter, content: cleanContent, branchLevels } = extractFrontmatter(content);
                
                // Parse cards (uses levels to get content correctly)
                const { cards } = parseMarkdown(cleanContent, branchLevels);

                // Flatten card contents (remove starting heading tags like # or ## from card contents)
                const flattenedBody = cards.map(card => {
                    const lines = card.content.split("\n");
                    const cleanedLines = lines.map((line, idx) => {
                        if (idx === 0) {
                            // Strip starting headings from the first line
                            return line.replace(/^(#{1,6})\s+/, "");
                        }
                        return line;
                    });
                    return cleanedLines.join("\n");
                }).join("\n\n") + "\n";

                // Remove branch-levels line from frontmatter
                const lines = frontmatter.split(/\r?\n/);
                const filteredLines = lines.filter(l => !l.trim().startsWith("branch-levels:"));
                let cleanedFrontmatter = filteredLines.join("\n");
                if (cleanedFrontmatter.trim() === "---" || cleanedFrontmatter.replace(/\r?\n/g, "").trim() === "------") {
                    cleanedFrontmatter = "";
                }

                await this.app.vault.modify(activeFile, cleanedFrontmatter + flattenedBody);
                new Notice("Converted note to flat normal paragraphs.");

                // Close the Branch Writing view leaf
                const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_BRANCH_WRITING);
                for (const l of leaves) {
                    const branchView = l.view as BranchWritingView;
                    if (branchView.file === activeFile) {
                        l.detach();
                    }
                }
            }
        });

        // Register settings tab
        this.addSettingTab(new BranchWritingSettingTab(this.app, this));

        // Sync with active leaf changes
        this.registerEvent(
            this.app.workspace.on("active-leaf-change", (leaf) => {
                if (!leaf) return;
                const view = leaf.view;
                if (view instanceof MarkdownView && view.file) {
                    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_BRANCH_WRITING);
                    for (const l of leaves) {
                        const branchView = l.view as BranchWritingView;
                        if (branchView.file !== view.file) {
                            branchView.setFile(view.file);
                        }
                    }
                }
                this.updateAllMarkdownHeaders();
            })
        );

        // Register layout-change to update toggle buttons on standard editor headers
        this.registerEvent(
            this.app.workspace.on("layout-change", () => {
                this.updateAllMarkdownHeaders();
            })
        );

        // Add toggle buttons on plugin startup
        this.app.workspace.onLayoutReady(() => {
            this.updateAllMarkdownHeaders();
        });
    }

    updateAllMarkdownHeaders() {
        this.app.workspace.iterateAllLeaves((leaf) => {
            const view = leaf.view;
            if (view instanceof MarkdownView) {
                this.addToggleHeaderButton(view);
            }
        });
    }

    addToggleHeaderButton(view: MarkdownView) {
        // Find view actions header container
        const headerActions = view.containerEl.querySelector(".view-actions");
        if (!headerActions) return;
        
        // Prevent duplicate buttons
        if (headerActions.querySelector(".branch-writing-toggle-action")) return;
        
        // Create new action item
        const actionBtn = headerActions.createEl("a", {
            cls: "view-action branch-writing-toggle-action",
            attr: { 
                "aria-label": "Open DIVERNODE Board", 
                "title": "Open DIVERNODE Board" 
            }
        });
        
        // Set Obsidian lucide icon: "git-branch"
        setIcon(actionBtn, "git-branch");
        
        // Click listener
        actionBtn.addEventListener("click", async (e) => {
            e.preventDefault();
            e.stopPropagation();
            const file = view.file;
            if (file) {
                await view.leaf.setViewState({
                    type: VIEW_TYPE_BRANCH_WRITING,
                    active: true
                });
                const branchView = view.leaf.view as BranchWritingView;
                await branchView.setFile(file);
            }
        });
    }

    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    }

    async saveSettings() {
        await this.saveData(this.settings);
        const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_BRANCH_WRITING);
        for (const l of leaves) {
            const branchView = l.view as BranchWritingView;
            branchView.renderBoard();
        }
    }

    async openBranchWritingView(file: TFile, split: boolean) {
        let leaf: WorkspaceLeaf | null = null;
        const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_BRANCH_WRITING);

        if (leaves.length > 0 && !split) {
            leaf = leaves[0];
            this.app.workspace.revealLeaf(leaf);
        } else {
            const activeLeaf = this.app.workspace.getMostRecentLeaf();
            if (split && activeLeaf) {
                leaf = this.app.workspace.createLeafBySplit(activeLeaf, "vertical");
            } else {
                leaf = this.app.workspace.getLeaf(false);
            }
            await leaf.setViewState({
                type: VIEW_TYPE_BRANCH_WRITING,
                active: true
            });
        }

        if (leaf) {
            const view = leaf.view as BranchWritingView;
            await view.setFile(file);
        }
    }
}

// Custom ItemView for Visual Board
export class BranchWritingView extends ItemView {
    file: TFile | null = null;
    frontmatter = ""; // Holds YAML block separately
    cards: RawCard[] = [];
    activeCardId: string | null = null;
    editCardId: string | null = null;
    isSaving = false;
    plugin: BranchWritingPlugin;
    boardEl: HTMLDivElement;
    toolbarEl: HTMLDivElement;

    // Undo / Redo History stacks
    historyStack: RawCard[][] = [];
    redoStack: RawCard[][] = [];
    previousColumnCount = 0;
    zoomFactor = 1.0;

    private isRendering = false;
    private renderQueued = false;

    constructor(leaf: WorkspaceLeaf, plugin: BranchWritingPlugin) {
        super(leaf);
        this.plugin = plugin;
    }

    getViewType(): string {
        return VIEW_TYPE_BRANCH_WRITING;
    }

    getDisplayText(): string {
        if (this.file) {
            return `DIVERNODE: ${this.file.basename}`;
        }
        return "DIVERNODE";
    }

    getIcon(): string {
        return "network";
    }

    async onOpen() {
        const container = this.contentEl;
        container.empty();
        container.addClass("branch-writing-container-view");

        this.toolbarEl = container.createDiv({ cls: "divernode-toolbar" });
        this.boardEl = container.createDiv({ cls: "branch-writing-board" });

        this.boardEl.addEventListener("click", (e) => {
            const target = e.target as HTMLElement;
            if (target === this.boardEl) {
                if (this.editCardId) {
                    this.saveActiveEdit();
                }
            }
        });

        // Touch gestures for mobile Pinch-to-Zoom
        let initialDistance = 0;
        let initialZoom = 1.0;
        let isPinching = false;

        const getDistance = (touch1: Touch, touch2: Touch): number => {
            const dx = touch1.clientX - touch2.clientX;
            const dy = touch1.clientY - touch2.clientY;
            return Math.sqrt(dx * dx + dy * dy);
        };

        this.boardEl.addEventListener("touchstart", (e: TouchEvent) => {
            if (e.touches.length === 2) {
                isPinching = true;
                initialDistance = getDistance(e.touches[0], e.touches[1]);
                initialZoom = this.zoomFactor;
                e.preventDefault();
            }
        }, { passive: false });

        this.boardEl.addEventListener("touchmove", (e: TouchEvent) => {
            if (isPinching && e.touches.length === 2) {
                const currentDistance = getDistance(e.touches[0], e.touches[1]);
                if (initialDistance > 0) {
                    const factor = currentDistance / initialDistance;
                    const targetZoom = Math.min(1.5, Math.max(0.5, initialZoom * factor));
                    if (Math.abs(targetZoom - this.zoomFactor) > 0.01) {
                        this.zoomFactor = targetZoom;
                        this.applyZoom();
                    }
                }
                e.preventDefault();
            }
        }, { passive: false });

        this.boardEl.addEventListener("touchend", () => {
            if (isPinching) {
                isPinching = false;
                initialDistance = 0;
            }
        });

        this.boardEl.addEventListener("touchcancel", () => {
            if (isPinching) {
                isPinching = false;
                initialDistance = 0;
            }
        });

        // Ctrl/Cmd + Mouse Wheel Zoom for Desktop
        this.boardEl.addEventListener("wheel", (e: WheelEvent) => {
            if (e.ctrlKey || e.metaKey) {
                e.preventDefault();
                const change = e.deltaY < 0 ? 0.05 : -0.05;
                this.zoomFactor = Math.min(1.5, Math.max(0.5, this.zoomFactor + change));
                this.applyZoom();
            }
        }, { passive: false });

        this.contentEl.addEventListener("keydown", this.handleKeyDown.bind(this));

        // Add action button to view header to switch back to normal Markdown Editor
        this.addAction("pencil", "Switch to Markdown Editor", async () => {
            if (this.file) {
                await this.leaf.setViewState({
                    type: "markdown",
                    active: true,
                    state: { file: this.file.path, mode: "source" }
                });
            }
        });

        this.registerEvent(
            this.app.vault.on("modify", async (modifiedFile) => {
                if (this.isSaving) return;
                if (this.file && modifiedFile === this.file) {
                    await this.loadFile();
                }
            })
        );
    }

    async onClose() {
        this.boardEl.empty();
        this.toolbarEl.empty();
    }

    applyZoom() {
        this.boardEl.style.zoom = this.zoomFactor.toString();
        const labelEl = this.toolbarEl.querySelector(".divernode-zoom-label");
        if (labelEl) {
            labelEl.setText(`${Math.round(this.zoomFactor * 100)}%`);
        }
    }

    renderToolbar() {
        this.toolbarEl.empty();
        if (!this.file) return;

        const pathIds = this.getActivePath();
        const breadcrumbsContainer = this.toolbarEl.createDiv({ cls: "divernode-breadcrumbs" });

        if (pathIds.length === 0) {
            breadcrumbsContainer.createSpan({ 
                cls: "divernode-breadcrumb-empty", 
                text: "Select a card to see path" 
            });
        } else {
            pathIds.forEach((id, idx) => {
                const card = this.cards.find(c => c.id === id);
                if (!card) return;

                let title = getCardTitle(card.content) || `Card ${card.id}`;
                if (title.length > 40) {
                    title = title.substring(0, 37) + "...";
                }

                const item = breadcrumbsContainer.createDiv({
                    cls: `divernode-breadcrumb-item${idx === pathIds.length - 1 ? " is-active" : ""}`,
                    text: title
                });

                item.addEventListener("click", () => {
                    if (this.editCardId) {
                        this.saveActiveEdit();
                    }
                    this.activeCardId = id;
                    this.renderBoard();
                    this.scrollToActiveCard();
                });

                if (idx < pathIds.length - 1) {
                    breadcrumbsContainer.createSpan({
                        cls: "divernode-breadcrumb-divider",
                        text: " > "
                    });
                }
            });
        }

        // Zoom Widget
        const zoomWidget = this.toolbarEl.createDiv({ cls: "divernode-zoom-widget" });
        
        const zoomOutBtn = zoomWidget.createDiv({ 
            cls: "divernode-zoom-btn", 
            attr: { title: "Zoom Out" },
            text: "－"
        });
        zoomOutBtn.addEventListener("click", () => {
            this.zoomFactor = Math.max(0.5, this.zoomFactor - 0.1);
            this.applyZoom();
        });

        const zoomLabel = zoomWidget.createDiv({ 
            cls: "divernode-zoom-label", 
            attr: { title: "Reset Zoom" },
            text: `${Math.round(this.zoomFactor * 100)}%`
        });
        zoomLabel.addEventListener("click", () => {
            this.zoomFactor = 1.0;
            this.applyZoom();
        });

        const zoomInBtn = zoomWidget.createDiv({ 
            cls: "divernode-zoom-btn", 
            attr: { title: "Zoom In" },
            text: "＋"
        });
        zoomInBtn.addEventListener("click", () => {
            this.zoomFactor = Math.min(1.5, this.zoomFactor + 0.1);
            this.applyZoom();
        });
    }

    async setFile(file: TFile) {
        this.file = file;
        this.activeCardId = null;
        this.editCardId = null;
        this.historyStack = [];
        this.redoStack = [];
        this.previousColumnCount = 0;
        this.zoomFactor = 1.0;
        await this.loadFile();
    }

    async loadFile() {
        if (!this.file) return;
        const fullContent = await this.app.vault.read(this.file);
        
        // 1. Separate YAML properties and levels from content
        const { frontmatter, content, branchLevels } = extractFrontmatter(fullContent);
        this.frontmatter = frontmatter;

        // Remember selection path of titles to restore it post-parsing
        const oldPath = this.getPathTitles(this.activeCardId);

        // 2. Parse remaining content
        const { cards } = parseMarkdown(content, branchLevels);
        this.cards = cards;

        // 3. Try to restore active selection by title path
        const restoredId = this.findIdByPath(oldPath);
        if (restoredId) {
            this.activeCardId = restoredId;
        } else if (this.cards.length > 0) {
            // Default selection
            const roots = this.getChildren(null);
            this.activeCardId = roots.length > 0 ? roots[0].id : this.cards[0].id;
        } else {
            this.activeCardId = null;
        }

        this.renderBoard();
        this.app.workspace.requestSaveLayout();
    }

    async saveFile() {
        if (!this.file) return;
        
        // Update YAML with levels array
        const levels = this.cards.map(c => c.level);
        const updatedFrontmatter = updateFrontmatterLevels(this.frontmatter, levels);
        const newMarkdown = serializeMarkdown(this.cards);
        
        this.isSaving = true;
        await this.app.vault.modify(this.file, updatedFrontmatter + newMarkdown);
        this.isSaving = false;
        
        this.frontmatter = updatedFrontmatter;
    }

    // Capture and push current state into history stack for Undo
    pushHistory() {
        const stateCopy = this.cards.map(c => ({ ...c }));
        this.historyStack.push(stateCopy);
        this.redoStack = []; // Clear redo stack on new structural changes
        if (this.historyStack.length > 50) {
            this.historyStack.shift();
        }
    }

    async undo() {
        if (this.historyStack.length === 0) {
            new Notice("Nothing to Undo");
            return;
        }

        const currentStateCopy = this.cards.map(c => ({ ...c }));
        this.redoStack.push(currentStateCopy);

        const prevState = this.historyStack.pop();
        if (prevState) {
            const oldPath = this.getPathTitles(this.activeCardId);
            this.cards = prevState;
            await this.saveFile();

            const restoredId = this.findIdByPath(oldPath);
            if (restoredId) {
                this.activeCardId = restoredId;
            } else if (this.cards.length > 0) {
                this.activeCardId = this.cards[0].id;
            }
            this.renderBoard();
            new Notice("Undo");
        }
    }

    async redo() {
        if (this.redoStack.length === 0) {
            new Notice("Nothing to Redo");
            return;
        }

        const currentStateCopy = this.cards.map(c => ({ ...c }));
        this.historyStack.push(currentStateCopy);

        const nextState = this.redoStack.pop();
        if (nextState) {
            const oldPath = this.getPathTitles(this.activeCardId);
            this.cards = nextState;
            await this.saveFile();

            const restoredId = this.findIdByPath(oldPath);
            if (restoredId) {
                this.activeCardId = restoredId;
            } else if (this.cards.length > 0) {
                this.activeCardId = this.cards[0].id;
            }
            this.renderBoard();
            new Notice("Redo");
        }
    }

    // Helper: Find child cards of parent
    getChildren(parentId: string | null): RawCard[] {
        if (!parentId) {
            return this.cards.filter(c => c.level === 1);
        }
        const index = this.cards.findIndex(c => c.id === parentId);
        if (index === -1) return [];

        const parentLevel = this.cards[index].level;
        const children: RawCard[] = [];

        for (let i = index + 1; i < this.cards.length; i++) {
            const card = this.cards[i];
            if (card.level <= parentLevel) break; // Hit sibling or parent level
            if (card.level === parentLevel + 1) {
                children.push(card);
            }
        }
        return children;
    }

    // Helper: Find active card path ancestors
    getActivePath(): string[] {
        if (!this.activeCardId) return [];
        const path: string[] = [this.activeCardId];
        let currentId = this.activeCardId;

        while (true) {
            const index = this.cards.findIndex(c => c.id === currentId);
            if (index === -1) break;
            const currentCard = this.cards[index];

            // Parent is nearest preceding card with level < currentLevel
            let parentIndex = -1;
            for (let i = index - 1; i >= 0; i--) {
                if (this.cards[i].level < currentCard.level) {
                    parentIndex = i;
                    break;
                }
            }

            if (parentIndex === -1) break;
            currentId = this.cards[parentIndex].id;
            path.unshift(currentId);
        }
        return path;
    }

    // Helper: get path titles for selection tracking
    getPathTitles(activeId: string | null): string[] {
        if (!activeId) return [];
        const path: string[] = [];
        let currentId = activeId;
        
        while (true) {
            const card = this.cards.find(c => c.id === currentId);
            if (!card) break;
            path.unshift(getCardTitle(card.content));
            
            const parentId = this.getParentId(currentId);
            if (!parentId) break;
            currentId = parentId;
        }
        return path;
    }

    // Helper: find new transient ID matching active path titles
    findIdByPath(pathTitles: string[]): string | null {
        if (pathTitles.length === 0) return null;
        for (const card of this.cards) {
            const title = getCardTitle(card.content);
            if (card.level === pathTitles.length && title === pathTitles[pathTitles.length - 1]) {
                const path = this.getPathTitles(card.id);
                if (JSON.stringify(path) === JSON.stringify(pathTitles)) {
                    return card.id;
                }
            }
        }
        return null;
    }

    // Helper: Compute Section Numbers mapping
    computeSectionNumbers(): Map<string, string> {
        const numbers = new Map<string, string>();
        const activeIndices: number[] = [];

        for (const card of this.cards) {
            const lvl = card.level - 1;
            activeIndices[lvl] = (activeIndices[lvl] || 0) + 1;
            activeIndices.length = lvl + 1;
            numbers.set(card.id, activeIndices.slice(0, lvl + 1).join("."));
        }
        return numbers;
    }

    // Explicitly restore DOM focus to active card element to capture key presses
    focusActiveCard() {
        setTimeout(() => {
            const activeEl = this.boardEl.querySelector(".is-active") as HTMLElement;
            if (activeEl) {
                activeEl.focus();
            }
        }, 50);
    }

    // Render columns and card board
    async renderBoard() {
        if (this.isRendering) {
            this.renderQueued = true;
            return;
        }
        this.isRendering = true;
        this.renderQueued = false;

        try {
            await this.performRenderBoard();
        } finally {
            this.isRendering = false;
            if (this.renderQueued) {
                this.renderQueued = false;
                setTimeout(() => this.renderBoard(), 0);
            }
        }
    }

    async performRenderBoard() {
        this.renderToolbar();

        // Save scroll positions before wiping DOM
        const savedBoardScrollLeft = this.boardEl.scrollLeft;
        const savedColumnScrollTops: { [level: number]: number } = {};
        this.boardEl.querySelectorAll(".branch-writing-column").forEach((colEl: HTMLElement, idx) => {
            const level = idx + 1;
            savedColumnScrollTops[level] = colEl.scrollTop;
        });

        this.boardEl.empty();
        this.boardEl.style.zoom = this.zoomFactor.toString();
        if (!this.file) {
            this.boardEl.createDiv({ cls: "branch-writing-empty-column-state", text: "No file loaded." });
            return;
        }

        if (this.cards.length === 0) {
            const emptyState = this.boardEl.createDiv({ cls: "branch-writing-empty-column-state" });
            emptyState.createDiv({ text: "Empty note. Add the first card to get started." });
            const btn = emptyState.createEl("button", { text: "+ Add First Card" });
            btn.addEventListener("click", () => this.addNewCard(null));
            return;
        }

        const path = this.getActivePath();
        const numColumns = Math.max(1, path.length + 1);
        const sectionNumbers = this.plugin.settings.showSectionNumbers ? this.computeSectionNumbers() : null;

        // Get active card level to determine which column is actively changing content
        const activeCard = this.cards.find(c => c.id === this.activeCardId);
        const activeCardLevel = activeCard ? activeCard.level : 1;

        for (let colIdx = 0; colIdx < numColumns; colIdx++) {
            const parentId = colIdx === 0 ? null : path[colIdx - 1];
            const colLevel = colIdx + 1;

            const colCards = this.getChildren(parentId);
            const columnEl = this.boardEl.createDiv({ cls: "branch-writing-column" });
            if (colIdx >= this.previousColumnCount && this.previousColumnCount > 0) {
                columnEl.addClass("column-slide-in");
            }

            // Title Header
            const header = columnEl.createDiv({ cls: "branch-writing-column-header" });
            const titleSpan = header.createDiv({ cls: "branch-writing-column-title" });
            titleSpan.createSpan({ text: `Level ${colLevel}` });
            
            // Add Drag and Drop listeners to column background
            this.setupColumnDragAndDrop(columnEl, parentId, colLevel);

            // Render Cards
            for (const card of colCards) {
                const cardEl = columnEl.createDiv({ 
                    cls: "branch-writing-card",
                    attr: { tabindex: "0", draggable: "true" }
                });

                // Apply card-fade-in to cards in changing columns (to the right of the active selection level)
                if (colLevel > activeCardLevel) {
                    cardEl.addClass("card-fade-in");
                }

                // Apply states
                if (card.id === this.activeCardId) {
                    cardEl.addClass("is-active");
                } else if (path.includes(card.id)) {
                    cardEl.addClass("is-active-path");
                } else if (this.activeCardId !== null) {
                    cardEl.addClass("is-dimmed");
                }

                // Drag & Drop
                this.setupCardDragAndDrop(cardEl, card);

                // Click select -> Instantly starts editing
                cardEl.addEventListener("mousedown", (e) => {
                    if (card.id !== this.activeCardId || this.editCardId !== card.id) {
                        e.stopPropagation();
                        if (this.editCardId) {
                            this.saveActiveEdit();
                        }
                        this.activeCardId = card.id;
                        this.editCardId = card.id;
                        this.renderBoard();
                    }
                });

                // Double click edit
                cardEl.addEventListener("dblclick", (e) => {
                    e.stopPropagation();
                    this.startEditing(card.id);
                });

                // Meta Header (Actions / Numbers)
                const meta = cardEl.createDiv({ cls: "branch-writing-card-meta" });
                if (sectionNumbers && sectionNumbers.has(card.id)) {
                    meta.createDiv({ 
                        cls: "branch-writing-card-number", 
                        text: sectionNumbers.get(card.id) 
                    });
                } else {
                    meta.createDiv(); // Spacer
                }

                // Actions Menu
                const actions = meta.createDiv({ cls: "branch-writing-card-actions" });
                
                const editBtn = actions.createDiv({ cls: "branch-writing-card-action-btn", attr: { title: "Edit" } });
                editBtn.createSpan({ text: "✎" });
                editBtn.addEventListener("click", (e) => {
                    e.stopPropagation();
                    this.startEditing(card.id);
                });

                const addBtn = actions.createDiv({ cls: "branch-writing-card-action-btn", attr: { title: "Add Subtopic" } });
                addBtn.createSpan({ text: "＋" });
                addBtn.addEventListener("click", (e) => {
                    e.stopPropagation();
                    this.addNewCard(card.id);
                });

                const delBtn = actions.createDiv({ cls: "branch-writing-card-action-btn", attr: { title: "Delete" } });
                delBtn.createSpan({ text: "🗑" });
                delBtn.addEventListener("click", (e) => {
                    e.stopPropagation();
                    this.deleteCardAction(card.id);
                });

                // Content
                const contentEl = cardEl.createDiv({ cls: "branch-writing-card-content markdown-rendered" });
                if (card.id === this.editCardId) {
                    // Edit state
                    cardEl.addClass("is-editing");
                    const textarea = contentEl.createEl("textarea", {
                        cls: "branch-writing-card-textarea"
                    });
                    textarea.value = card.content;
                    
                    const autoExpand = () => {
                        textarea.style.height = "auto";
                        textarea.style.height = textarea.scrollHeight + "px";
                    };

                    textarea.addEventListener("input", autoExpand);
                    
                    // Attach link suggestions autocomplete suggester!
                    new LinkSuggest(this.app, textarea);
                    
                    // Reset vertical scroll on parent containers when mobile keyboard pops up
                    textarea.addEventListener("focus", () => {
                        setTimeout(() => {
                            let parent = textarea.parentElement;
                            while (parent) {
                                if (parent.scrollTop > 0 && !parent.classList.contains("branch-writing-column")) {
                                    parent.scrollTop = 0;
                                }
                                parent = parent.parentElement;
                            }
                            cardEl.scrollIntoView({ block: "nearest", behavior: "smooth" });
                        }, 150);
                    });

                    setTimeout(() => {
                        textarea.focus();
                        autoExpand();
                    }, 50);

                    // Tab, Shift+Tab, Enter, and --- key listeners to match Obsidian editor style
                    textarea.addEventListener("keydown", async (e: KeyboardEvent) => {
                        const start = textarea.selectionStart;
                        const end = textarea.selectionEnd;
                        const val = textarea.value;

                        // 1. Handle Tab / Shift+Tab for list indentation
                        if (e.key === "Tab") {
                            e.preventDefault();
                            e.stopPropagation();

                            const lineStart = val.lastIndexOf("\n", start - 1) + 1;
                            const lineEnd = val.indexOf("\n", start);
                            const currentLine = val.substring(lineStart, lineEnd === -1 ? val.length : lineEnd);

                            if (e.shiftKey) {
                                // Outdent
                                if (currentLine.startsWith("    ")) {
                                    textarea.value = val.substring(0, lineStart) + currentLine.substring(4) + val.substring(lineEnd === -1 ? val.length : lineEnd);
                                    textarea.selectionStart = textarea.selectionEnd = Math.max(lineStart, start - 4);
                                } else if (currentLine.startsWith("\t")) {
                                    textarea.value = val.substring(0, lineStart) + currentLine.substring(1) + val.substring(lineEnd === -1 ? val.length : lineEnd);
                                    textarea.selectionStart = textarea.selectionEnd = Math.max(lineStart, start - 1);
                                }
                            } else {
                                // Indent
                                textarea.value = val.substring(0, lineStart) + "    " + currentLine + val.substring(lineEnd === -1 ? val.length : lineEnd);
                                textarea.selectionStart = textarea.selectionEnd = start + 4;
                            }
                            autoExpand();
                        }

                        // 2. Handle Enter key for auto-lists and card splitting
                        if (e.key === "Enter" && !e.shiftKey) {
                            const lineStart = val.lastIndexOf("\n", start - 1) + 1;
                            const currentLine = val.substring(lineStart, start);

                            // A. Split card if line contains exactly "---"
                            if (currentLine.trim() === "---") {
                                e.preventDefault();
                                e.stopPropagation();

                                const beforeSplit = val.substring(0, lineStart).trim();
                                const afterSplit = val.substring(start).trim();

                                card.content = beforeSplit || "New Card";

                                const newCards = [...this.cards];
                                const currentIndex = newCards.findIndex(c => c.id === card.id);
                                const newCard: RawCard = {
                                    id: "",
                                    level: card.level,
                                    content: afterSplit || "New Card"
                                };
                                newCards.splice(currentIndex + 1, 0, newCard);

                                for (let i = 0; i < newCards.length; i++) {
                                    newCards[i].id = `c-${i}`;
                                }

                                this.cards = newCards;
                                this.editCardId = null;
                                this.activeCardId = `c-${currentIndex + 1}`;

                                await this.saveFile();
                                this.renderBoard();
                                this.scrollToActiveCard();

                                setTimeout(() => {
                                    this.startEditing(this.activeCardId!);
                                }, 100);
                                return;
                            }

                            // B. Auto-continue lists
                            const bulletMatch = currentLine.match(/^(\s*-\s+)/);
                            if (bulletMatch) {
                                // If list prefix is empty, delete list prefix and end list
                                if (currentLine.trim() === "-") {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    textarea.value = val.substring(0, lineStart) + val.substring(start);
                                    textarea.selectionStart = textarea.selectionEnd = lineStart;
                                } else {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    const prefix = "\n" + bulletMatch[1];
                                    textarea.value = val.substring(0, start) + prefix + val.substring(start);
                                    textarea.selectionStart = textarea.selectionEnd = start + prefix.length;
                                }
                                autoExpand();
                            }
                        }

                        // 3. Bold Shortcut (Ctrl/Cmd + B)
                        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
                            e.preventDefault();
                            e.stopPropagation();
                            const selectedText = val.substring(start, end);
                            const replacement = `**${selectedText}**`;
                            textarea.value = val.substring(0, start) + replacement + val.substring(end);
                            textarea.selectionStart = start + 2;
                            textarea.selectionEnd = start + 2 + selectedText.length;
                            autoExpand();
                        }

                        // 4. Italic Shortcut (Ctrl/Cmd + I)
                        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "i") {
                            e.preventDefault();
                            e.stopPropagation();
                            const selectedText = val.substring(start, end);
                            const replacement = `*${selectedText}*`;
                            textarea.value = val.substring(0, start) + replacement + val.substring(end);
                            textarea.selectionStart = start + 1;
                            textarea.selectionEnd = start + 1 + selectedText.length;
                            autoExpand();
                        }

                        // 5. Toggle Checkbox / Task List (Ctrl/Cmd + Enter)
                        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                            e.preventDefault();
                            e.stopPropagation();
                            
                            const lineStart = val.lastIndexOf("\n", start - 1) + 1;
                            const lineEnd = val.indexOf("\n", start);
                            const currentLine = val.substring(lineStart, lineEnd === -1 ? val.length : lineEnd);
                            
                            let newLine = currentLine;
                            if (currentLine.match(/^\s*-\s+\[[ xX]\]\s+/)) {
                                if (currentLine.includes("- [ ]")) {
                                    newLine = currentLine.replace("- [ ]", "- [x]");
                                } else {
                                    newLine = currentLine.replace(/^\s*-\s+\[[ xX]\]\s+/, "");
                                }
                            } else if (currentLine.match(/^\s*-\s+/)) {
                                newLine = currentLine.replace(/^\s*-\s+/, "- [ ] ");
                            } else {
                                newLine = "- " + currentLine;
                            }
                            
                            textarea.value = val.substring(0, lineStart) + newLine + val.substring(lineEnd === -1 ? val.length : lineEnd);
                            const cursorOffset = newLine.length - currentLine.length;
                            textarea.selectionStart = textarea.selectionEnd = start + cursorOffset;
                            autoExpand();
                        }

                        // 6. Handle ArrowUp at first line of textarea to navigate up
                        if (e.key === "ArrowUp") {
                            const valBeforeCursor = val.substring(0, start);
                            if (!valBeforeCursor.includes("\n")) {
                                e.preventDefault();
                                e.stopPropagation();
                                card.content = textarea.value.trim();
                                await this.saveActiveEdit();
                                
                                const siblings = this.getChildren(this.getParentId(card.id));
                                const sibIdx = siblings.findIndex(c => c.id === card.id);
                                if (sibIdx > 0) {
                                    this.activeCardId = siblings[sibIdx - 1].id;
                                    this.editCardId = this.activeCardId;
                                    this.renderBoard();
                                    this.scrollToActiveCard();
                                }
                            }
                        }

                        // 7. Handle ArrowDown at last line of textarea to navigate down
                        if (e.key === "ArrowDown") {
                            const valAfterCursor = val.substring(start);
                            if (!valAfterCursor.includes("\n")) {
                                e.preventDefault();
                                e.stopPropagation();
                                card.content = textarea.value.trim();
                                await this.saveActiveEdit();
                                
                                const siblings = this.getChildren(this.getParentId(card.id));
                                const sibIdx = siblings.findIndex(c => c.id === card.id);
                                if (sibIdx < siblings.length - 1) {
                                    this.activeCardId = siblings[sibIdx + 1].id;
                                    this.editCardId = this.activeCardId;
                                    this.renderBoard();
                                    this.scrollToActiveCard();
                                }
                            }
                        }

                        // 8. Handle ArrowLeft at start of text to navigate to parent
                        if (e.key === "ArrowLeft" && start === 0) {
                            e.preventDefault();
                            e.stopPropagation();
                            card.content = textarea.value.trim();
                            await this.saveActiveEdit();
                            
                            const parentId = this.getParentId(card.id);
                            if (parentId) {
                                this.activeCardId = parentId;
                                this.editCardId = this.activeCardId;
                                this.renderBoard();
                                this.scrollToActiveCard();
                            }
                        }

                        // 9. Handle ArrowRight at end of text to navigate to child
                        if (e.key === "ArrowRight" && start === val.length) {
                            e.preventDefault();
                            e.stopPropagation();
                            card.content = textarea.value.trim();
                            await this.saveActiveEdit();
                            
                            const children = this.getChildren(card.id);
                            if (children.length > 0) {
                                this.activeCardId = children[0].id;
                                this.editCardId = this.activeCardId;
                                this.renderBoard();
                                this.scrollToActiveCard();
                            }
                        }

                        // 3. Bold Shortcut (Ctrl/Cmd + B)
                        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
                            e.preventDefault();
                            e.stopPropagation();
                            const selectedText = val.substring(start, end);
                            const replacement = `**${selectedText}**`;
                            textarea.value = val.substring(0, start) + replacement + val.substring(end);
                            textarea.selectionStart = start + 2;
                            textarea.selectionEnd = start + 2 + selectedText.length;
                            autoExpand();
                        }

                        // 4. Italic Shortcut (Ctrl/Cmd + I)
                        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "i") {
                            e.preventDefault();
                            e.stopPropagation();
                            const selectedText = val.substring(start, end);
                            const replacement = `*${selectedText}*`;
                            textarea.value = val.substring(0, start) + replacement + val.substring(end);
                            textarea.selectionStart = start + 1;
                            textarea.selectionEnd = start + 1 + selectedText.length;
                            autoExpand();
                        }

                        // 5. Toggle Checkbox / Task List (Ctrl/Cmd + Enter)
                        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                            e.preventDefault();
                            e.stopPropagation();
                            
                            const lineStart = val.lastIndexOf("\n", start - 1) + 1;
                            const lineEnd = val.indexOf("\n", start);
                            const currentLine = val.substring(lineStart, lineEnd === -1 ? val.length : lineEnd);
                            
                            let newLine = currentLine;
                            if (currentLine.match(/^\s*-\s+\[[ xX]\]\s+/)) {
                                if (currentLine.includes("- [ ]")) {
                                    newLine = currentLine.replace("- [ ]", "- [x]");
                                } else {
                                    newLine = currentLine.replace(/^\s*-\s+\[[ xX]\]\s+/, "");
                                }
                            } else if (currentLine.match(/^\s*-\s+/)) {
                                newLine = currentLine.replace(/^\s*-\s+/, "- [ ] ");
                            } else {
                                newLine = "- " + currentLine;
                            }
                            
                            textarea.value = val.substring(0, lineStart) + newLine + val.substring(lineEnd === -1 ? val.length : lineEnd);
                            const cursorOffset = newLine.length - currentLine.length;
                            textarea.selectionStart = textarea.selectionEnd = start + cursorOffset;
                            autoExpand();
                        }
                    });

                    textarea.addEventListener("click", (e) => e.stopPropagation());

                    // Save / Cancel footer
                    const footer = cardEl.createDiv({ cls: "branch-writing-card-edit-footer" });
                    const cancel = footer.createEl("button", { text: "Cancel", cls: "mod-warning" });
                    cancel.addEventListener("click", (e) => {
                        e.stopPropagation();
                        this.editCardId = null;
                        this.renderBoard();
                        this.focusActiveCard();
                    });

                    const save = footer.createEl("button", { text: "Save", cls: "mod-cta" });
                    save.addEventListener("click", async (e) => {
                        e.stopPropagation();
                        await this.saveActiveEdit();
                    });
                } else {
                    // Read state
                    await MarkdownRenderer.render(
                        this.app,
                        card.content,
                        contentEl,
                        this.file?.path || "",
                        this
                    );

                    // Allow interactively checking/unchecking checkboxes in preview mode
                    const checkboxes = contentEl.querySelectorAll("input[type='checkbox'].task-list-item-checkbox");
                    checkboxes.forEach((cb: HTMLInputElement, cbIdx) => {
                        cb.removeAttribute("disabled");
                        cb.addEventListener("click", async (ev) => {
                            ev.stopPropagation(); // Prevent opening edit mode
                            
                            const taskRegex = /^(\s*[-*]\s+\[)([ xX])(\]\s+)/gm;
                            let matchCount = 0;
                            
                            const newContent = card.content.replace(taskRegex, (match, prefix, state, suffix) => {
                                if (matchCount === cbIdx) {
                                    const newState = state === " " ? "x" : " ";
                                    matchCount++;
                                    return prefix + newState + suffix;
                                }
                                matchCount++;
                                return match;
                            });
                            
                            if (newContent !== card.content) {
                                card.content = newContent;
                                this.pushHistory();
                                await this.saveFile();
                                this.renderBoard();
                            }
                        });
                    });

                    // Intercept and open internal links (wikilinks or markdown internal links)
                    contentEl.addEventListener("click", (e) => {
                        const target = e.target as HTMLElement;
                        const linkEl = target.closest("a.internal-link") as HTMLElement;
                        if (linkEl) {
                            e.preventDefault();
                            e.stopPropagation();
                            const href = linkEl.getAttribute("data-href") || linkEl.getAttribute("href");
                            if (href) {
                                this.app.workspace.openLinkText(href, this.file?.path || "", e.ctrlKey || e.metaKey);
                            }
                        }
                    });
                }
            }

            // Sibling/Child Adder Button
            const colAdd = columnEl.createDiv({ 
                cls: "branch-writing-add-btn",
                text: parentId ? "+ Add Subtopic" : "+ Add Topic"
            });
            colAdd.addEventListener("click", () => this.addNewCard(parentId));
        }

        // Restore scroll positions synchronously
        this.boardEl.scrollLeft = savedBoardScrollLeft;
        this.boardEl.querySelectorAll(".branch-writing-column").forEach((colEl: HTMLElement, idx) => {
            const level = idx + 1;
            if (savedColumnScrollTops[level] !== undefined) {
                colEl.scrollTop = savedColumnScrollTops[level];
            }
        });

        // Only auto-scroll to the right if we opened a new column
        if (numColumns > this.previousColumnCount && this.previousColumnCount > 0) {
            setTimeout(() => {
                this.boardEl.scrollLeft = this.boardEl.scrollWidth;
            }, 100);
        }

        this.previousColumnCount = numColumns;
        this.focusActiveCard();
    }

    startEditing(cardId: string) {
        this.editCardId = cardId;
        this.activeCardId = cardId;
        this.renderBoard();
    }

    async saveActiveEdit() {
        if (!this.editCardId) return;
        const cardEl = this.boardEl.querySelector(".is-editing");
        if (cardEl) {
            const textarea = cardEl.querySelector("textarea") as HTMLTextAreaElement;
            if (textarea) {
                const text = textarea.value.trim();
                const index = this.cards.findIndex(c => c.id === this.editCardId);
                if (index !== -1) {
                    if (this.cards[index].content !== text) {
                        this.pushHistory(); // Capture undo state only if text was modified
                        this.cards[index].content = text;
                        await this.saveFile();
                    }
                    this.editCardId = null;
                    this.renderBoard();
                    this.focusActiveCard();
                }
            }
        }
    }

    // Hierarchical Actions
    async addNewCard(parentId: string | null) {
        if (this.editCardId) {
            await this.saveActiveEdit();
        }

        this.pushHistory(); // Capture undo state

        let newCards: RawCard[];
        let newCardId: string;

        if (parentId) {
            const res = this.addChildHelper(this.cards, parentId);
            newCards = res.newCards;
            newCardId = res.newCardId;
        } else {
            const roots = this.getChildren(null);
            if (roots.length > 0) {
                const lastRoot = roots[roots.length - 1];
                const res = this.addSiblingHelper(this.cards, lastRoot.id);
                newCards = res.newCards;
                newCardId = res.newCardId;
            } else {
                newCardId = "c-0";
                newCards = [{ id: newCardId, level: 1, content: "New Topic" }];
            }
        }

        this.cards = newCards;
        this.activeCardId = newCardId;
        this.editCardId = newCardId;
        await this.saveFile();
        this.renderBoard();
    }

    addChildHelper(cards: RawCard[], parentCardId: string) {
        const index = cards.findIndex(c => c.id === parentCardId);
        if (index === -1) return { newCards: cards, newCardId: "" };

        const parentLevel = cards[index].level;
        const level = parentLevel + 1;

        let insertIndex = index + 1;
        while (insertIndex < cards.length && cards[insertIndex].level > parentLevel) {
            insertIndex++;
        }

        const newCards = [...cards];
        const newCard: RawCard = { id: "", level, content: "New Card" };
        newCards.splice(insertIndex, 0, newCard);

        for (let i = 0; i < newCards.length; i++) {
            newCards[i].id = `c-${i}`;
        }
        const newCardId = newCards[insertIndex].id;

        return { newCards, newCardId };
    }

    addSiblingHelper(cards: RawCard[], selectedCardId: string) {
        const index = cards.findIndex(c => c.id === selectedCardId);
        if (index === -1) return { newCards: cards, newCardId: "" };

        const level = cards[index].level;
        let insertIndex = index + 1;
        while (insertIndex < cards.length && cards[insertIndex].level > level) {
            insertIndex++;
        }

        const newCards = [...cards];
        const newCard: RawCard = { id: "", level, content: "New Sibling" };
        newCards.splice(insertIndex, 0, newCard);

        for (let i = 0; i < newCards.length; i++) {
            newCards[i].id = `c-${i}`;
        }
        const newCardId = newCards[insertIndex].id;

        return { newCards, newCardId };
    }

    async deleteCardAction(cardId: string) {
        if (this.editCardId === cardId) {
            this.editCardId = null;
        }

        const index = this.cards.findIndex(c => c.id === cardId);
        if (index === -1) return;

        this.pushHistory(); // Capture undo state

        const card = this.cards[index];
        const level = card.level;
        let deleteCount = 1;
        while (index + deleteCount < this.cards.length && this.cards[index + deleteCount].level > level) {
            deleteCount++;
        }

        let nextSelectedId: string | null = null;
        if (index + deleteCount < this.cards.length) {
            nextSelectedId = this.cards[index + deleteCount].id;
        } else if (index > 0) {
            nextSelectedId = this.cards[index - 1].id;
        }

        this.cards.splice(index, deleteCount);
        
        for (let i = 0; i < this.cards.length; i++) {
            this.cards[i].id = `c-${i}`;
        }

        if (nextSelectedId) {
            const nextIdx = Math.min(index, this.cards.length - 1);
            this.activeCardId = nextIdx >= 0 ? `c-${nextIdx}` : null;
        } else {
            this.activeCardId = null;
        }

        await this.saveFile();
        this.renderBoard();
        new Notice("Deleted card branch.");
    }

    // Keyboard controls handler
    async handleKeyDown(e: KeyboardEvent) {
        if (this.editCardId) {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                await this.saveActiveEdit();
            } else if (e.key === "Escape") {
                e.preventDefault();
                this.editCardId = null;
                this.renderBoard();
                this.focusActiveCard();
            }
            return;
        }

        if (!this.activeCardId) return;

        // 1. Intercept Undo (Cmd + Z / Ctrl + Z)
        if (e.key === "z" && (e.ctrlKey || e.metaKey) && !e.shiftKey) {
            e.preventDefault();
            await this.undo();
            return;
        }

        // 2. Intercept Redo (Cmd + Shift + Z / Ctrl + Shift + Z / Cmd + Y)
        if (
            (e.key === "z" && (e.ctrlKey || e.metaKey) && e.shiftKey) ||
            (e.key === "y" && (e.ctrlKey || e.metaKey))
        ) {
            e.preventDefault();
            await this.redo();
            return;
        }

        const index = this.cards.findIndex(c => c.id === this.activeCardId);
        if (index === -1) return;

        const card = this.cards[index];
        const siblings = this.getChildren(this.getParentId(card.id));
        const sibIdx = siblings.findIndex(c => c.id === card.id);

        if (e.key === "Enter") {
            e.preventDefault();
            this.startEditing(card.id);
        } else if (e.key === "ArrowUp" && !(e.altKey || e.metaKey || e.shiftKey)) {
            e.preventDefault();
            if (sibIdx > 0) {
                this.activeCardId = siblings[sibIdx - 1].id;
                this.renderBoard();
                this.scrollToActiveCard();
            }
        } else if (e.key === "ArrowDown" && !(e.altKey || e.metaKey || e.shiftKey)) {
            e.preventDefault();
            if (sibIdx < siblings.length - 1) {
                this.activeCardId = siblings[sibIdx + 1].id;
                this.renderBoard();
                this.scrollToActiveCard();
            }
        } else if (e.key === "ArrowLeft") {
            e.preventDefault();
            const parentId = this.getParentId(card.id);
            if (parentId) {
                this.activeCardId = parentId;
                this.renderBoard();
                this.scrollToActiveCard();
            }
        } else if (e.key === "ArrowRight") {
            e.preventDefault();
            const children = this.getChildren(card.id);
            if (children.length > 0) {
                this.activeCardId = children[0].id;
                this.renderBoard();
                this.scrollToActiveCard();
            }
        } else if (e.key === "Tab") {
            e.preventDefault();
            this.pushHistory(); // Capture undo state
            if (e.shiftKey) {
                this.cards[index].level = Math.max(1, card.level - 1);
            } else {
                this.cards[index].level = card.level + 1;
            }
            await this.saveFile();
            this.renderBoard();
            this.scrollToActiveCard();
        } else if (e.key === "n" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            const parentId = this.getParentId(card.id);
            await this.addNewCard(parentId);
        } else if (e.key === "c" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            await this.addNewCard(card.id);
        } else if (e.key === "ArrowUp" && (e.altKey || e.metaKey || e.shiftKey)) {
            e.preventDefault();
            this.pushHistory(); // Capture undo state
            this.cards = this.moveCardUp(this.cards, card.id);
            await this.saveFile();
            this.renderBoard();
            this.scrollToActiveCard();
        } else if (e.key === "ArrowDown" && (e.altKey || e.metaKey || e.shiftKey)) {
            e.preventDefault();
            this.pushHistory(); // Capture undo state
            this.cards = this.moveCardDown(this.cards, card.id);
            await this.saveFile();
            this.renderBoard();
            this.scrollToActiveCard();
        }
    }

    getParentId(cardId: string): string | null {
        const index = this.cards.findIndex(c => c.id === cardId);
        if (index === -1) return null;
        const currentCard = this.cards[index];
        for (let i = index - 1; i >= 0; i--) {
            if (this.cards[i].level < currentCard.level) {
                return this.cards[i].id;
            }
        }
        return null;
    }

    scrollToActiveCard() {
        setTimeout(() => {
            const activeEl = this.boardEl.querySelector(".is-active");
            if (activeEl) {
                activeEl.scrollIntoView({ behavior: "auto", block: "nearest", inline: "nearest" });
            }
        }, 50);
    }

    // Card movement helpers
    moveCardUp(cards: RawCard[], cardId: string): RawCard[] {
        const index = cards.findIndex(c => c.id === cardId);
        if (index === -1) return cards;
        const card = cards[index];
        const level = card.level;

        let prevSiblingIndex = -1;
        for (let i = index - 1; i >= 0; i--) {
            if (cards[i].level === level) {
                prevSiblingIndex = i;
                break;
            } else if (cards[i].level < level) {
                break;
            }
        }

        if (prevSiblingIndex === -1) return cards;

        const siblingBlock = getBlockRange(cards, prevSiblingIndex);
        const activeBlock = getBlockRange(cards, index);

        const newCards = [...cards];
        const activeBlockItems = newCards.splice(activeBlock.start, activeBlock.end - activeBlock.start);
        newCards.splice(siblingBlock.start, 0, ...activeBlockItems);

        for (let i = 0; i < newCards.length; i++) {
            newCards[i].id = `c-${i}`;
        }
        
        const newActiveIdx = newCards.findIndex(c => c.content === card.content && c.level === card.level);
        if (newActiveIdx !== -1) {
            this.activeCardId = `c-${newActiveIdx}`;
        }

        return newCards;
    }

    moveCardDown(cards: RawCard[], cardId: string): RawCard[] {
        const index = cards.findIndex(c => c.id === cardId);
        if (index === -1) return cards;
        const card = cards[index];
        const level = card.level;

        let nextSiblingIndex = -1;
        const activeBlock = getBlockRange(cards, index);
        for (let i = activeBlock.end; i < cards.length; i++) {
            if (cards[i].level === level) {
                nextSiblingIndex = i;
                break;
            } else if (cards[i].level < level) {
                break;
            }
        }

        if (nextSiblingIndex === -1) return cards;

        const nextSiblingBlock = getBlockRange(cards, nextSiblingIndex);

        const newCards = [...cards];
        const nextSiblingBlockItems = newCards.splice(nextSiblingBlock.start, nextSiblingBlock.end - nextSiblingBlock.start);
        newCards.splice(index, 0, ...nextSiblingBlockItems);

        for (let i = 0; i < newCards.length; i++) {
            newCards[i].id = `c-${i}`;
        }
        
        const newActiveIdx = newCards.findIndex(c => c.content === card.content && c.level === card.level);
        if (newActiveIdx !== -1) {
            this.activeCardId = `c-${newActiveIdx}`;
        }

        return newCards;
    }

    // Setup drag and drop for individual cards
    setupCardDragAndDrop(cardEl: HTMLDivElement, card: RawCard) {
        cardEl.addEventListener("dragstart", (e) => {
            e.dataTransfer?.setData("text/plain", card.id);
            cardEl.addClass("is-dragging");
            if (e.dataTransfer) {
                e.dataTransfer.effectAllowed = "move";
            }
        });

        cardEl.addEventListener("dragend", () => {
            cardEl.removeClass("is-dragging");
            const dragged = this.boardEl.querySelectorAll(".drag-over-top, .drag-over-bottom, .drag-over-middle");
            dragged.forEach(el => {
                el.removeClass("drag-over-top");
                el.removeClass("drag-over-bottom");
                el.removeClass("drag-over-middle");
            });
        });

        cardEl.addEventListener("dragover", (e) => {
            e.preventDefault();
            const rect = cardEl.getBoundingClientRect();
            const relativeY = e.clientY - rect.top;
            const percentage = relativeY / rect.height;

            cardEl.removeClass("drag-over-top");
            cardEl.removeClass("drag-over-bottom");
            cardEl.removeClass("drag-over-middle");

            if (percentage < 0.25) {
                cardEl.addClass("drag-over-top");
            } else if (percentage > 0.75) {
                cardEl.addClass("drag-over-bottom");
            } else {
                cardEl.addClass("drag-over-middle");
            }
        });

        cardEl.addEventListener("dragleave", () => {
            cardEl.removeClass("drag-over-top");
            cardEl.removeClass("drag-over-bottom");
            cardEl.removeClass("drag-over-middle");
        });

        cardEl.addEventListener("drop", async (e) => {
            e.preventDefault();
            const draggedId = e.dataTransfer?.getData("text/plain");
            if (!draggedId || draggedId === card.id) return;

            const rect = cardEl.getBoundingClientRect();
            const relativeY = e.clientY - rect.top;
            const percentage = relativeY / rect.height;

            let position: "top" | "bottom" | "middle" = "middle";
            if (percentage < 0.25) {
                position = "top";
            } else if (percentage > 0.75) {
                position = "bottom";
            }

            const oldPath = this.getPathTitles(draggedId);

            this.pushHistory(); // Capture undo state

            this.cards = moveCardDragAndDrop(this.cards, draggedId, card.id, position);
            await this.saveFile();

            const newId = this.findIdByPath(oldPath);
            if (newId) this.activeCardId = newId;

            this.renderBoard();
        });
    }

    // Setup drag and drop for column backgrounds
    setupColumnDragAndDrop(columnEl: HTMLDivElement, parentId: string | null, colLevel: number) {
        columnEl.addEventListener("dragover", (e) => {
            e.preventDefault();
        });

        columnEl.addEventListener("drop", async (e) => {
            const target = e.target as HTMLElement;
            if (target !== columnEl && !target.classList.contains("branch-writing-add-btn") && !target.classList.contains("branch-writing-empty-column-state")) {
                return;
            }

            e.preventDefault();
            const draggedId = e.dataTransfer?.getData("text/plain");
            if (!draggedId) return;

            const dragIndex = this.cards.findIndex(c => c.id === draggedId);
            if (dragIndex === -1) return;

            const dragBlock = getBlockRange(this.cards, dragIndex);

            if (parentId) {
                const parentIndex = this.cards.findIndex(c => c.id === parentId);
                if (parentIndex >= dragBlock.start && parentIndex < dragBlock.end) {
                    new Notice("Cannot drag a card into its own sub-branch.");
                    return;
                }
            }

            const oldPath = this.getPathTitles(draggedId);

            this.pushHistory(); // Capture undo state

            const newCards = [...this.cards];
            const draggedItems = newCards.splice(dragBlock.start, dragBlock.end - dragBlock.start);
            draggedItems[0].level = colLevel;

            let insertIndex = newCards.length;
            if (parentId) {
                const parentIndex = newCards.findIndex(c => c.id === parentId);
                insertIndex = parentIndex + 1;
                while (insertIndex < newCards.length && newCards[insertIndex].level > newCards[parentIndex].level) {
                    insertIndex++;
                }
            }

            newCards.splice(insertIndex, 0, ...draggedItems);

            for (let i = 0; i < newCards.length; i++) {
                newCards[i].id = `c-${i}`;
            }

            this.cards = newCards;
            await this.saveFile();

            const newId = this.findIdByPath(oldPath);
            if (newId) this.activeCardId = newId;

            this.renderBoard();
        });
    }
}

// Settings Tab Class
class BranchWritingSettingTab extends PluginSettingTab {
    plugin: BranchWritingPlugin;

    constructor(app: App, plugin: BranchWritingPlugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    display(): void {
        const { containerEl } = this;
        containerEl.empty();

        containerEl.createEl("h2", { text: "DIVERNODE Settings" });

        new Setting(containerEl)
            .setName("Show section numbers")
            .setDesc("Display hierarchical section numbering (e.g. 1.2.4) on each card.")
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.showSectionNumbers)
                .onChange(async (value) => {
                    this.plugin.settings.showSectionNumbers = value;
                    await this.plugin.saveSettings();
                })
            );
    }
}
