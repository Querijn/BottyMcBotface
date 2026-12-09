import { SharedSettings } from "./SharedSettings";

import Discord = require("discord.js");

import { clearTimeout, setTimeout } from "timers";
import InteractionManager from "./InteractionManager";

interface LinkStruct {
    self: string;
    git: string;
    html: string;
}

interface GithubAPIStruct {
    name: string;
    path: string;
    sha: string;
    size: number;
    url: string;
    html_url: string;
    git_url: string;
    download_url: string;
    type: string;
    _links: LinkStruct;
}
interface GithubAPILibraryStruct {
    stargazers_count: number;
    description: string;
}

interface APILibraryLink {
    name: string;
    url: string;
}

interface APILibraryStruct {
    owner: string;
    repo: string;
    language: string;
    description: string;
    links: APILibraryLink[];
    metadata: any;
    tags: string[];
}

interface LibraryDescription {
    valid: boolean;
    stars: number;
    library: APILibraryStruct | null;
    links: string[];
}

interface LibraryPayload {
    content?: string;
    embeds?: Discord.EmbedBuilder[];
}

export default class RiotAPILibraries {
    private settings: SharedSettings;

    private lastCall: number;

    private fetchSettings: object;
    private languageList: string[] = [];
    private timeOut: NodeJS.Timeout | null;

    constructor(settings: SharedSettings, interactionManager?: InteractionManager) {
        const personalSettings = settings.botty;
        this.settings = settings;
        this.fetchSettings = {
            headers: {
                "Accept": "application/json",
                "Authorization": `Basic ${Buffer.from(personalSettings.github.username + ":" + personalSettings.github.password).toString("base64")}`,
                "Content-Type": "application/json",
            },
        };

        this.initList();

        const command = new Discord.SlashCommandBuilder()
            .setName("libs")
            .setDescription("Lists the community libraries for the Riot API")
            .addStringOption(opt => opt
                .setName("language")
                .setDescription("Language to list the libraries of (leave empty for the list of languages)")
                .setAutocomplete(true)
                .setRequired(false)
            ).addStringOption(opt => opt
                .setName("tags")
                .setDescription("Tags to filter on, space separated (defaults to the tags of the channel, or v4)")
                .setRequired(false)
            ).addBooleanOption(opt => opt
                .setName("ephemeral")
                .setDescription("Make the response only visible to you")
            ).toJSON();
        interactionManager?.addSlashCommand(command, true, false, this.onInteraction.bind(this));
    }

    public onLibs(message: Discord.Message, isAdmin: boolean, command: string, args: string[]) {
        if (!message.channel.isSendable()) return;

        let topics: string[] = ["v4"]; // Default tag applies to all channels that don't have specific tags and when no tags are specified in the command
        if ("name" in message.channel) {
            for (const [topic, tags] of Object.entries(this.settings.riotApiLibraries.channelTopics)) {
                if (message.channel.name.toLowerCase().includes(topic)) {
                    topics = tags
                    break;
                }
            }
        }

        if (args.length === 0) {
            return this.getList(message);
        }

        if (args.length > 1) {
            topics = args.slice(1).map(x => x.toLowerCase()); // Set the tags to the ones specified in the command
        }

        const param = args[0].toLowerCase();

        if (param === "list") {
            return this.getList(message);
        }

        return this.getListForLanguage(message, param, topics);
    }

    public async onInteraction(interaction: Discord.CommandInteraction | Discord.AutocompleteInteraction) {
        if (interaction.isAutocomplete()) {
            return this.onAutocomplete(interaction);
        }

        if (!interaction.isChatInputCommand()) return;
        if (interaction.commandName !== "libs") throw new Error("Unknown command");

        const language = interaction.options.get("language")?.value?.toString().toLowerCase() || "";
        const tagOption = interaction.options.get("tags")?.value?.toString() || "";
        const ephemeral = interaction.options.get("ephemeral")?.value as boolean ?? false;
        const flags = ephemeral ? Discord.MessageFlags.Ephemeral : undefined;

        if (language === "" || language === "list") {
            return interaction.reply({ content: this.getLanguageListMessage(), flags });
        }

        let tags: string[] = ["v4"]; // Default tag applies to all channels that don't have specific tags and when no tags are specified in the command
        const channelName = interaction.channel && "name" in interaction.channel ? interaction.channel.name : null;
        if (channelName) {
            for (const [topic, topicTags] of Object.entries(this.settings.riotApiLibraries.channelTopics)) {
                if (channelName.toLowerCase().includes(topic)) {
                    tags = topicTags
                    break;
                }
            }
        }
        if (tagOption.trim().length > 0) {
            tags = tagOption.trim().toLowerCase().split(/[\s,]+/); // Set the tags to the ones specified in the command
        }

        // Fetching the libraries takes well over the three seconds we have to reply in.
        await interaction.deferReply({ flags });

        try {
            await interaction.editReply(await this.getLibraryListPayload(language, tags));
        }
        catch (e) {
            console.error(`Received an error while outputting the library list for ${language}: ${e}`);
            await interaction.editReply({ content: "Something went wrong" }).catch(console.error);
        }
    }

    private onAutocomplete(interaction: Discord.AutocompleteInteraction) {
        const focused = interaction.options.getFocused(true);
        if (focused.name !== "language") return interaction.respond([]);

        const query = focused.value.toLowerCase();
        const aliases = this.settings.riotApiLibraries.aliases;

        const matches = this.languageList
            .filter(language => {
                const name = language.toLowerCase();
                if (name.includes(query)) return true;
                return (aliases[name] || []).some(alias => alias.toLowerCase().includes(query));
            })
            .sort((a, b) => {
                const aFirst = a.toLowerCase().startsWith(query) ? 0 : 1;
                const bFirst = b.toLowerCase().startsWith(query) ? 0 : 1;
                return aFirst - bFirst || a.localeCompare(b);
            });

        return interaction.respond(matches.slice(0, 25).map(language => ({ name: language, value: language })))
            .catch((e) => console.error("Autocomplete interaction response failed", e.stack));
    }

    private async describeAPILibrary(json: GithubAPIStruct, tags: string[] = ["v4"]): Promise<LibraryDescription> {

        const libraryResponse = await fetch(json.download_url);
        const libraryInfo: APILibraryStruct = await libraryResponse.json() as APILibraryStruct;

        const hasAllTags = tags.every(tag => libraryInfo.tags?.includes(tag));
        if (!hasAllTags) {
            return { stars: 0, valid: false, library: null, links: [] };
        }

        const repoResponsePromise = fetch(`https://api.github.com/repos/${libraryInfo.owner}/${libraryInfo.repo}`, this.fetchSettings);

        // Make a list of the links
        const githubLink = `github.com/${libraryInfo.owner}/${libraryInfo.repo}`;
        let links = libraryInfo.links ? libraryInfo.links.map(link => `[${link.name}](${link.url})`) : []; // Can be empty array or null, sigh

        if (links.length === 0 || links.every(l => l.indexOf(githubLink) === -1)) {
            // Make sure there is at least the github link
            links = [`[Github](https://${githubLink})`].concat(links);
        }

        const repoResponse = await repoResponsePromise;
        const repoInfo: GithubAPILibraryStruct = await repoResponse.json() as GithubAPILibraryStruct;

        if(!libraryInfo.description){
            libraryInfo.description = repoInfo.description;
        }

        return {
            library: libraryInfo,
            links,
            stars: repoInfo.stargazers_count,
            valid: true,
        };
    }

    private async initList() {
        try {
            const response = await fetch(this.settings.riotApiLibraries.baseURL, this.fetchSettings);
            if (response.status !== 200) {
                console.error(this.settings.riotApiLibraries.githubErrorList + response.status);
                return;
            }

            const languageNames = (await response.json() as GithubAPIStruct[]).map(x => x.name);

            this.languageList = [];
            for (const language of languageNames) {
                try {
                    const libraries = await this.getLibrariesForLanguage(language);
                    if (libraries.length === 0) continue;
                    this.languageList.push(language);
                }
                catch (e) {
                    console.warn(`Unable to fetch library data for language ${language}: ${e}`);
                }
            }

            console.log("Riot API library languages updated: " + this.languageList.join(", "));
        }
        catch (e) {
            console.warn(`Unable to fetch all library data: ${e}`);
        }

        if (this.timeOut) {
            clearTimeout(this.timeOut);
            this.timeOut = null;
        }
        this.timeOut = setTimeout(this.initList.bind(this), this.settings.riotApiLibraries.checkInterval);
    }

    private getLanguageListMessage(): string {
        return this.settings.riotApiLibraries.languageList.replace("{languages}", "`" + this.languageList.join(", ") + "`");
    }

    private async getList(message: Discord.Message) {
        if (!message.channel.isSendable()) return;
        message.channel.send(this.getLanguageListMessage());
    }

    private async getLibrariesForLanguage(language: string, tags: string[] = ["v4"]): Promise<LibraryDescription[]> {
        const response = await fetch(this.settings.riotApiLibraries.baseURL + language, this.fetchSettings);
        switch (response.status) {
            case 200: {
                // continue
                break;
            }
            case 404: {
                throw new Error(`I found no libraries for ${language}.`);
            }
            default: {
                throw new Error(this.settings.riotApiLibraries.githubErrorLanguage + response.status);
            }
        }

        const libraryList = await response.json();
        if (!Array.isArray(libraryList) || libraryList.length === 0 || !libraryList[0].sha) {
            throw new Error(this.settings.riotApiLibraries.noLanguage + language);
        }
        const promises = libraryList.map(lib => this.describeAPILibrary(lib, tags));
        const libraryDescriptions = (await Promise.all(promises))
            .filter(l => l.valid && l.library); // Only valid ones

        return libraryDescriptions;
    }

    private getLanguageColor(language: string): number {
        const languageColors: { [key: string]: number } = {
            "javascript": 0XF1E05A,
            "typescript": 0X2B7489,
            "python": 0X3572A5,
            "c-sharp": 0X7355DD,
            "cpp": 0XF34B7D,
            "c": 0X555555,
            "java": 0XB07219,
            "php": 0X777BB4,
            "ruby": 0x701516,
            "go": 0x00ADD8,
            "rust": 0XDEA584,
            "swift": 0XF05139,
        };

        const normalizedLanguage = language.toLowerCase();
        return languageColors[normalizedLanguage] || 0x242429;
    }

    private resolveLanguage(language: string): string {
        // Check if alias
        for (const [key, values] of Object.entries(this.settings.riotApiLibraries.aliases)) {
            if (values.find(self => self.toLowerCase() === language)) {
                return key;
            }
        }

        return language;
    }

    private async getLibraryListPayload(language: string, tags: string[] = ["v4"]): Promise<LibraryPayload> {
        language = this.resolveLanguage(language);

        let libraryDescriptions: LibraryDescription[];
        try {
            libraryDescriptions = (await this.getLibrariesForLanguage(language, tags))
                .sort((a, b) => b.stars - a.stars); // Sort by stars
        }
        catch (e) {
            return { content: e instanceof Error ? e.message : `${e}` };
        }

        if (libraryDescriptions.length === 0) {
            return { content: `No up-to-date libraries found for ${language} tagged with \`${tags.join("\`, \`")}\`` };
        }

        const embed = new Discord.EmbedBuilder({ title: `List of libraries for ${language}:` })
            .setColor(this.getLanguageColor(language));
        for (const desc of libraryDescriptions) {
            if (!desc.library) {
                // https://github.com/Microsoft/TypeScript/issues/18562
                continue;
            }
            embed.addFields([{
                name: `${desc.library.repo} (★ ${desc.stars ? desc.stars : "0"})`,
                value: `${desc.library.description ? desc.library.description + "\n" : " "}${desc.links.join(", ")}`
            }]);
        }

        return { embeds: [embed] };
    }

    private async getListForLanguage(message: Discord.Message, language: string, tags: string[] = ["v4"]): Promise<void> {
        if (!message.channel.isSendable()) return;

        const editMessagePromise = message.channel.send(`Fetching the list of libraries for ${this.resolveLanguage(language)}, this post will be edited with the result.`);

        const payload = await this.getLibraryListPayload(language, tags);

        let editMessage = await editMessagePromise;
        if (Array.isArray(editMessage)) { editMessage = editMessage[0]; }

        editMessage.edit(payload);
    }
}
